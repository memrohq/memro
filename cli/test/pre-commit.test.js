// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "../src/child.js";
import { resourceFor } from "../src/hook.js";
import { preCommit, checkStaged } from "../src/pre-commit.js";

const session = "codex:fixture";
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro-index-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 8 }));
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=disabled", ...args], { cwd });
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(cwd, ".memro"));
  write(".memro/rules.md", "- Never use `eval`\n");
  write("source file", "old\n");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const claim = (file, extra) => ({ resource: resourceFor(file, cwd), session_id: session, expires_at: new Date(Date.now()+60000).toISOString(), ...extra });
  return { git, write, claim, cwd, check: claims => checkStaged({ cwd, session, claims }) };
}

test("checks staged additions against indexed rules despite unstaged edits", t => {
  const { git, write, claim, check } = fixture(t);
  write("source file", "eval(input)\n");
  git("add", "source file");
  write("source file", "safe\n");
  write(".memro/rules.md", "");
  assert.match(check([claim("source file")]).join(" "), /eval/);
  git("add", "source file");
  assert.deepEqual(check([claim("source file")]), []);
});

test("both names of a rename need live local claims from this session", t => {
  const { git, claim, check } = fixture(t);
  git("mv", "source file", "next");
  for (const extra of [{ session_id: "other" }, { expires_at: new Date(0).toISOString() }, { machine: "remote" }]) {
    assert.match(check([claim("next"), claim("source file", extra)]).join(" "), /source file/);
  }
  assert.deepEqual(check([claim("source file"), claim("next")]), []);
});

test("a directory hold covers its files but no sibling prefixes", t => {
  const { cwd, git, write, claim, check } = fixture(t);
  fs.mkdirSync(path.join(cwd, "src"));
  write("src/new", "new");
  write("src-other", "new");
  git("add", "src/new", "src-other");
  assert.deepEqual(check([claim("src")]), ['Missing active claim for "src-other"']);
  assert.deepEqual(check([claim("src"), claim("src-other")]), []);
});

test("the hook checks a proven coordinator and rejects a stale port before sending credentials", async t => {
  const { createHmac } = await import("node:crypto");
  const { cwd, git, write, claim } = fixture(t);
  write("source file", "new");
  git("add", "source file");
  const settings = { port: 12345, token: "fixture", enabled: true };
  let authenticated = 0, valid = false;
  const run = () => preCommit({ cwd, env: { MEMRO_SESSION_ID: session }, settings, request: async (url, opts) => {
    assert.equal(opts.redirect, "error");
    if (new URL(url).pathname === "/health") {
      assert.equal(opts.headers, undefined);
      const nonce = new URL(url).searchParams.get("nonce");
      return Response.json({ proof: valid ? createHmac("sha256", settings.token).update(nonce).digest("hex") : "wrong" });
    }
    authenticated++;
    assert.equal(opts.headers.Authorization, "Bearer fixture");
    return Response.json({ claims: [claim("source file")] });
  } });
  await assert.rejects(run(), /verify/);
  assert.equal(authenticated, 0);
  valid = true;
  assert.deepEqual(await run(), []);
  assert.equal(authenticated, 1);
});

test("entry point blocks a missing claim and accepts the same staged edit once held", async t => {
  const { createHmac } = await import("node:crypto");
  const { createServer } = await import("node:http");
  const { promisify } = await import("node:util");
  const { execFile } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { cwd, git, write, claim } = fixture(t);
  write("source file", "new\n");
  git("add", "source file");
  const claims = [];
  const server = createServer((req, res) => {
    const nonce = new URL(req.url, "http://localhost").searchParams.get("nonce");
    res.end(JSON.stringify(nonce ? { proof: createHmac("sha256", "fixture").update(nonce).digest("hex") } : { claims }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  write(".memro/local.json", JSON.stringify({ enabled: true, token: "fixture", port: server.address().port }));
  const run = () => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../src/pre-commit.js", import.meta.url))],
    { cwd, env: { HOME: cwd, USERPROFILE: cwd, MEMRO_HOME: cwd, MEMRO_SESSION_ID: session, PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot, MEMRO_PRECOMMIT_BINARY: process.env.MEMRO_PRECOMMIT_BINARY } });
  await assert.rejects(run(), /Missing active claim/);
  claims.push(claim("source file"));
  await run();
});
