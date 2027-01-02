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
import { decodePlan } from "../src/plan.js";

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
  let saved, scope, exclusive = false;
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
      { resource: "agents/codex:editor", session_id: "codex:editor", status: { state: "working", changed_files: [{ path: "shop/src/tax.js" }] } },
      saved, ...(!exclusive ? [{ ...file, session_id: session }] : []),
      { ...file, session_id: "codex:peer", expires_at: new Date(Date.now() + 60000).toISOString() },
      { ...file, session_id: "codex:gone", released_at: "2000-01-01T00:00:00Z" },
      { ...file, session_id: "codex:expired", expires_at: "2000-01-01T00:00:00Z" },
      { resource: "agents/codex:finished", session_id: "codex:finished", status: { state: "finished", changed_files: [{ path: file.resource }] } },
    ] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
  const plan = () => promisify(execFile)(process.execPath, [cli, "plan", "child/src/cart.js", "child/src/tax.js"], {
    cwd: home, encoding: "utf8", timeout: 15000, env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, MEMRO_HOME: home,
      MEMRO_API_URL: "http://127.0.0.1:" + server.address().port, MEMRO_API_KEY: "fixture", MEMRO_DISABLE_AUTO_UPDATE: "1",
      CODEX_THREAD_ID: thread,
    },
  });
  const stdout = await plan();
  assert.match(stdout, /overlap with codex:peer/);
  assert.doesNotMatch(stdout, /should go first/, "an ambiguous hold cannot establish order");
  assert.equal(stdout.includes(session), false, stdout);
  assert.doesNotMatch(stdout, /overlap with plan:|codex:gone|codex:expired|codex:finished/);
  assert.ok(saved.repo_id);
  assert.equal(scope, saved.repo_id);

  exclusive = true;
  const ordered = await plan();
  assert.match(ordered, /codex:peer holds src\/cart\.js and should go first/);
  assert.match(ordered, /overlap with codex:editor.*tax\.js.*coordinate via (?:memro|npx memro-cli) send/i);
  assert.doesNotMatch(ordered, /Work on another part first/);
});

test("a Git workspace publishes separate plans for itself, a nested repo and its linked worktree", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "plan-nested-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const workspace = path.join(home, "workspace,local");
  const repo = path.join(workspace, "shop");
  const linked = path.join(workspace, "feature");
  fs.mkdirSync(repo, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd });
  for (const [cwd, name] of [[workspace, "workspace"], [repo, "shop"]]) {
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "remote", "add", "origin", `https://example.test/acme/${name}.git`);
  }
  git(repo, "-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base");
  git(repo, "worktree", "add", "-q", "-b", "feature", linked);

  const saved = [], scopes = [];
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      saved.push(JSON.parse(raw));
      return res.end(JSON.stringify({ granted: true }));
    }
    scopes.push(new URL(req.url, "http://localhost").searchParams.get("repo_id"));
    res.end(JSON.stringify({ claims: [] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
  const plan = (...args) => promisify(execFile)(process.execPath, [cli, "plan", ...args], {
    cwd: workspace, encoding: "utf8", timeout: 15000, env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, MEMRO_HOME: home,
      MEMRO_API_URL: "http://127.0.0.1:" + server.address().port, MEMRO_API_KEY: "fixture", MEMRO_DISABLE_AUTO_UPDATE: "1",
    },
  });
  await plan("README.md", "shop/src/new.js,feature/src/new.js", path.join(repo, "docs"));
  assert.equal(saved.length, 3);
  assert.ok(saved.every((row) => row.repo_id));
  assert.notEqual(saved[0].repo_id, saved[1].repo_id);
  assert.equal(saved[1].repo_id, saved[2].repo_id);
  assert.deepEqual(scopes, saved.map((row) => row.repo_id));
  assert.equal(new Set(saved.map((row) => row.resource)).size, 3);
  assert.deepEqual(saved.map(({ intent }) => {
    const { branch, paths, checkout } = decodePlan(intent);
    return [branch, paths, checkout];
  }), [[workspace, "main", ["README.md"]], [repo, "main", ["src/new.js", "docs"]], [linked, "feature", ["src/new.js"]]]
    .map(([cwd, branch, paths]) => [branch, paths, `${cwd.replace(/\\/g, "/")}@${os.hostname()}`]));

  git(repo, "remote", "remove", "origin");
  await plan("shop/new-file.js");
  assert.equal(saved.at(-1).repo_id, "", "the outer remote must not leak into a local-only claim");
  assert.equal(scopes.at(-1), null, "the overlap query must also omit the outer repo ID");

  git(linked, "switch", "--quiet", "--detach");
  saved.length = 0;
  await assert.rejects(plan("README.md", "feature/file.js"), /named branch/);
  assert.equal(saved.length, 0, "validate all branches before publishing any plan");
});
