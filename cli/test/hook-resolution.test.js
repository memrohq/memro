// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { tempDir } from "../test-support/temp.js";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "../src/child.js";
import fs from "node:fs";
import path from "node:path";
import { isolateGit } from "../test-support/git-env.js";
import "../test-support/workspace-env.js";

const root = tempDir("memro-resolution-test-");
isolateGit(root);
const home = path.join(root, "home");
fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ enabled: false }));
process.env.MEMRO_HOME = process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.MEMRO_HOOKS_DIR = path.join(home, ".memro", "hooks");
// A detached scanner cannot use this file's mocked API and can recreate
// the fixture after teardown. Scanner behavior has its own tests.
process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
const { flushReports, handle } = await import("../src/hook.js");
// The hook can still launch --scan-symbols independently of the conflict
// scanner. It creates cache directories even after the hook has returned.
const { drainSymbolScans } = await import("../src/symbol-status.js");
afterEach(async () => {
  await flushReports();
  await drainSymbolScans();
});

const cfg = { api: "https://api.test", apiKey: "test-key" };

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture(name) {
  const cwd = path.join(root, name);
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "remote", "add", "origin", `git@github.com:acme/${name}.git`);
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  fs.writeFileSync(path.join(cwd, "a.js"), "base\n");
  git(cwd, "add", "a.js");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "switch", "-qc", "feature/current");
  fs.writeFileSync(path.join(cwd, "a.js"), "feature\n");
  git(cwd, "commit", "-qam", "feature edit");
  git(cwd, "switch", "main");
  fs.writeFileSync(path.join(cwd, "b.js"), "main update\n");
  git(cwd, "add", "b.js");
  git(cwd, "commit", "-qm", "main update");
  git(cwd, "switch", "feature/current");
  return cwd;
}

function serve(cwd) {
  const calls = [];
  const otherCheckout = `${path.join(root, "other-checkout").replaceAll("\\", "/")}@other-machine`;
  globalThis.fetch = async (url, init = {}) => {
    const route = url.slice(cfg.api.length);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ route, body });
    let result = {};
    if (route === "/coordination/claim") {
      result = body.resource.startsWith("agents/")
        ? { granted: true }
        : { granted: false, holder_session: "codex:other123", intent: `Codex editing a.js [${otherCheckout}]` };
    } else if (route === "/coordination/active") {
      result = { claims: [{ resource: "agents/codex:other123", session_id: "codex:other123", reason: `working · acme [${otherCheckout}] [memro-branch:feat%2Fother]` }], intents: [] };
    } else if (route === "/coordination/conflict-notice") {
      result = { notified: true };
    }
    return { ok: true, json: async () => result };
  };
  return calls;
}

const editInput = (cwd) => ({
  hook_event_name: "PreToolUse", session_id: "feedbeef99", cwd,
  tool_name: "Edit", tool_input: { file_path: path.join(cwd, "a.js") },
});
const gitInput = (cwd, event, command, tool_use_id = "rebase-1") => ({
  hook_event_name: event, session_id: "feedbeef99", cwd, tool_name: "Bash",
  tool_input: { command }, tool_use_id,
});

test("a clean same-file rebase with no merge-tree conflict emits no false resolution event", async () => {
  fs.mkdirSync(home, { recursive: true });
  const cwd = fixture("clean-rebase");
  const calls = serve(cwd);
  await handle(editInput(cwd), cfg);
  const command = "git rebase main";
  await handle(gitInput(cwd, "PreToolUse", command), cfg);
  git(cwd, "rebase", "main");
  await handle({ ...gitInput(cwd, "PostToolUse", command), tool_response: "not used" }, cfg);
  await flushReports();
  const events = calls.filter((x) => x.route === "/coordination/events").flatMap((x) => x.body.events);
  assert.equal(events.some((x) => x.outcome === "overlap-resolved"), false,
    "a file-level same-path claim is not evidence of a real conflict");
  assert.equal(JSON.stringify(events).includes("not used"), false);
});

test("a failed or no-op rebase does not claim a clean resolution", async () => {
  fs.mkdirSync(home, { recursive: true });
  const cwd = fixture("failed-rebase");
  const calls = serve(cwd);
  await handle(editInput(cwd), cfg);
  const command = "git rebase missing-branch";
  await handle(gitInput(cwd, "PreToolUse", command), cfg);
  await handle({ ...gitInput(cwd, "PostToolUse", command), tool_response: "fatal: invalid upstream" }, cfg);
  await flushReports();
  const events = calls.filter((x) => x.route === "/coordination/events").flatMap((x) => x.body.events);
  assert.equal(events.some((x) => x.outcome === "overlap-resolved"), false);
});
