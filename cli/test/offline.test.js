// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Fully local mode (#364): with no account and no network, agents on one
// machine see each other, are warned before editing the same file and can
// message each other, and nothing is sent anywhere but 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "../src/child.js";
import "../test-support/workspace-env.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-offline-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.MEMRO_HOOKS_DIR = path.join(home, ".memro", "hooks");
delete process.env.MEMRO_API_KEY;
process.env.MEMRO_HOOK_WAIT_SECONDS = "0"; // refuse at once instead of waiting in line for the holder
delete process.env.MEMRO_API_URL;
fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ mode: "local" }));
fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ enabled: true }));

const { handle, loadConfig } = await import("../src/hook.js");
const { serve } = await import("../src/local.js");
const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
// Asynchronous: the coordinator runs in this process and must keep answering.
const run = (env, ...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, [cli, ...args], { env, cwd: env.MEMRO_TEST_CWD || process.cwd() });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  child.on("close", (status) => resolve({ status, stdout, stderr }));
});

test("offline: agents see each other, are warned on the same file and can message, without the network", async (t) => {
  const contacted = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => { contacted.push(new URL(String(url)).hostname); return realFetch(url, init); };
  const coordinator = await serve({ port: 0, cloud: null });
  t.after(() => { coordinator.close(); globalThis.fetch = realFetch; });

  const cfg = loadConfig();
  assert.deepEqual(cfg, { api: "", apiKey: "", localOnly: true });

  const repo = path.join(home, "shop");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  fs.writeFileSync(path.join(repo, "src", "cart.js"), "export const total = 0;\n");
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args]);
  git("add", "."); git("commit", "-qm", "init");
  git("remote", "add", "origin", "https://github.com/acme/shop.git"); // names the repo; never fetched
  const other = repo; // same checkout: the second edit is refused, naming the holder
  const env = { ...process.env, HOME: home, USERPROFILE: home, MEMRO_TEST_CWD: repo }; // the CLI runs inside the project

  await handle({ hook_event_name: "UserPromptSubmit", session_id: "aaaa1111-0000", cwd: repo, prompt: "Fix the cart total" }, cfg, "claude-code");
  await handle({ hook_event_name: "UserPromptSubmit", session_id: "bbbb2222-0000", cwd: other, prompt: "Add a discount" }, cfg, "claude-code");
  await handle({ hook_event_name: "UserPromptSubmit", session_id: "cccc3333-0000", cwd: repo, prompt: "Write the docs" }, cfg, "codex");

  const edit = (session, root) => handle({ hook_event_name: "PreToolUse", session_id: session, cwd: root, tool_name: "Edit",
    tool_input: { file_path: path.join(root, "src", "cart.js"), old_string: "0", new_string: "1" } }, cfg, "claude-code");
  const first = await edit("aaaa1111-0000", repo);
  assert.notEqual(first?.hookSpecificOutput?.permissionDecision, "deny", "the first agent may edit");
  const second = JSON.stringify(await edit("bbbb2222-0000", other));
  assert.match(second, /aaaa1111/, "the second agent is told who holds the file");

  const sent = await run(env, "send", "claude-code:bbbb2222", "I'm on cart.js, take discounts.js");
  assert.equal(sent.status, 0, sent.stderr + sent.stdout);
  const delivered = JSON.stringify(await handle({ hook_event_name: "UserPromptSubmit", session_id: "bbbb2222-0000", cwd: other, prompt: "continue" }, cfg, "claude-code"));
  assert.match(delivered, /take discounts\.js/, "the message reaches the other agent");

  const board = await run(env, "agents");
  assert.equal(board.status, 0, board.stderr);
  for (const s of ["claude-code:aaaa1111", "claude-code:bbbb2222", "codex:cccc3333"]) assert.match(board.stdout, new RegExp(s));

  // Memory stays on this machine: remember, recall, and the fact shows up when
  // an agent first edits the file it names.
  const kept = await run(env, "remember", "shop/src/tax.js rounds every total to whole cents");
  assert.equal(kept.status, 0, kept.stderr + kept.stdout);
  assert.match(kept.stdout, /on this machine/);
  const found = await run(env, "recall", "tax rounding");
  assert.match(found.stdout, /rounds every total to whole cents/);
  fs.writeFileSync(path.join(repo, "src", "tax.js"), "export const tax = 0;\n");
  const note = JSON.stringify(await handle({ hook_event_name: "PreToolUse", session_id: "cccc3333-0000", cwd: repo, tool_name: "Edit",
    tool_input: { file_path: path.join(repo, "src", "tax.js"), old_string: "0", new_string: "1" } }, cfg, "claude-code"));
  assert.match(note, /whole cents/, "the remembered fact is shown on the first edit of that file");

  const doctor = await run(env, "doctor");
  assert.match(doctor.stdout, /offline only/);
  const recall = await run(env, "summary");
  assert.match(recall.stderr + recall.stdout, /offline-only/, "account features say so instead of reaching the network");

  assert.deepEqual([...new Set(contacted)], ["127.0.0.1"], "only the local coordinator was contacted");
});
