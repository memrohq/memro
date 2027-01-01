// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "../src/child.js";

const bin = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const noSqlite = process.allowedNodeEnvironmentFlags.has("--no-experimental-sqlite") ? ["--no-experimental-sqlite"] : [];

function profile(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-runtime-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, MEMRO_HOME: home, CODEX_HOME: path.join(home, ".codex"),
    MEMRO_KEYCHAIN: "off", MEMRO_LOCAL_PORT: "0", MEMRO_DISABLE_AUTO_UPDATE: "1",
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const run = (...args) => spawnSync(process.execPath, args, { cwd: home, env, encoding: "utf8", timeout: 15000 });
  return { home, dir: path.join(home, ".memro"), run };
}

test("account connect works on Node 18 without SQLite, even with pending offline notes", t => {
  const { home, dir, run } = profile(t);
  const stub = path.join(home, "api.cjs");
  fs.writeFileSync(stub, `global.fetch = async url => {
    if (new URL(url).pathname !== "/auth/whoami") throw Error("unexpected request");
    return Response.json({ agent_id: "account-fixture" });
  };`);
  fs.mkdirSync(dir);
  const legacy = path.join(dir, "local-memory.json");
  fs.writeFileSync(legacy, '[{"content":"pending"}]');
  const child = run(...noSqlite, "--require", stub, bin, "connect", "--yes", "--client", "cursor",
    "--no-hooks", "--no-instructions", "--key", "memro_sk_fixture");
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout + child.stderr, /account-fixt/);
  assert.equal(fs.readFileSync(legacy, "utf8"), '[{"content":"pending"}]');
  assert.equal(fs.existsSync(path.join(dir, "local-memory.sqlite")), false);
});

test("unsupported runtimes refuse offline setup before creating a profile or notes", t => {
  const { home, dir, run } = profile(t);
  for (const args of [["local", "on"], ["connect", "--offline", "--client", "codex"], ["offline", "--client", "codex"], ["quickstart", "codex"]]) {
    const child = run(...noSqlite, bin, ...args);
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /Update Node.*22\.13.*node:sqlite/i);
    for (const file of ["credentials.json", "local.json", "local-memory.json", "local-memory.sqlite"]) {
      assert.equal(fs.existsSync(path.join(dir, file)), false, file);
    }
    assert.equal(fs.existsSync(path.join(home, ".codex", "config.toml")), false);
  }
});

test("offline setup migrates once and a subsequent local on keeps every note", async t => {
  const { sqliteAvailable, openLightStore } = await import("../src/light-store.js");
  if (!sqliteAvailable()) return t.skip("requires SQLite");
  const { dir, run } = profile(t);
  fs.mkdirSync(dir);
  const legacy = path.join(dir, "local-memory.json");
  const file = path.join(dir, "local-memory.sqlite");
  const raw = '[{"id":"a","project_id":"p","content":"hello"},{"id":"b","content":"世界"}]';
  fs.writeFileSync(legacy, raw);
  for (const args of [["connect", "--offline", "--client", "codex"], ["local", "on"]]) {
    const child = run(bin, ...args);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(fs.readFileSync(legacy + ".migrated", "utf8"), raw);
    const store = openLightStore(file);
    try { assert.deepEqual(store.records(), JSON.parse(raw)); } finally { store.close(); }
  }
});

test("the version floor also applies when an older Node exposes experimental SQLite", t => {
  const { home, dir, run } = profile(t);
  const stub = path.join(home, "version.cjs");
  fs.writeFileSync(stub, 'Object.defineProperty(process.versions, "node", { value: "22.12.0" });');
  const child = run("--require", stub, bin, "local", "on");
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /Update Node.*22\.13/);
  assert.equal(fs.existsSync(path.join(dir, "local.json")), false);
});
