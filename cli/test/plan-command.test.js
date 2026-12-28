// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "../src/child.js";
import { promisify } from "node:util";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shortSessionId } from "../src/workspace.js";

test("manual plans from a workspace ignore the caller's hook and history but keep live peer edits", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plan-command-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, "child");
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://example.test/acme/shop.git");
  const thread = "019b5e8c-1c2d-7a3b-8c4d-5e6f7a8b9c0d";
  const session = "codex:" + shortSessionId(thread, "codex");
  let saved, scope;
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      saved = JSON.parse(raw);
      return res.end(JSON.stringify({ granted: true }));
    }
    scope = new URL(req.url, "http://localhost").searchParams.get("repo_id");
    const file = { resource: "shop/src/cart.js" };
    res.end(JSON.stringify({ claims: [
      saved, { ...file, session_id: session },
      { ...file, session_id: "codex:peer" },
      { ...file, session_id: "codex:gone", released_at: "2000-01-01T00:00:00Z" },
      { ...file, session_id: "codex:expired", expires_at: "2000-01-01T00:00:00Z" },
      { resource: "agents/codex:finished", session_id: "codex:finished", status: { state: "finished", changed_files: [{ path: file.resource }] } },
    ] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
  const stdout = await promisify(execFile)(process.execPath, [cli, "plan", "child/src/cart.js"], {
    cwd: home, encoding: "utf8", timeout: 15000, env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, MEMRO_HOME: home,
      MEMRO_API_URL: "http://127.0.0.1:" + server.address().port, MEMRO_API_KEY: "fixture", MEMRO_DISABLE_AUTO_UPDATE: "1",
      CODEX_THREAD_ID: thread,
    },
  });
  assert.match(stdout, /overlap with codex:peer/);
  assert.equal(stdout.includes(session), false, stdout);
  assert.doesNotMatch(stdout, /overlap with plan:|codex:gone|codex:expired|codex:finished/);
  assert.ok(saved.repo_id);
  assert.equal(scope, saved.repo_id);
});
