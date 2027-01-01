// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "../src/child.js";
import { hasPendingMemories, lightDatabase, openLightStore, sqliteAvailable } from "../src/light-store.js";
import { createLocalMemory } from "../src/local.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-light-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "local-memory.json");
}

const sqlite = { skip: !sqliteAvailable() };

test("migration keeps every field and is idempotent across a crash before rename", sqlite, t => {
  const file = fixture(t);
  const records = [{ id: "a", content: "東京", saved_by: "codex:abc", project_id: "shop" },
    { id: "b", content: "payment", replaces: "a", session_id: "old" }];
  const raw = JSON.stringify(records);
  fs.writeFileSync(file, raw);
  const first = openLightStore(file);
  assert.deepEqual(first.records(), records);
  first.close();
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(file + ".migrated", "utf8"), raw);
  fs.writeFileSync(file, raw);
  const reopened = openLightStore(file);
  try { assert.deepEqual(reopened.records(), records); } finally { reopened.close(); }
  if (process.platform !== "win32") assert.equal(fs.statSync(lightDatabase(file)).mode & 0o077, 0);
});

test("a bad legacy row rolls back migration and preserves the original", sqlite, t => {
  const file = fixture(t);
  const raw = JSON.stringify([{ id: "a", content: "keep" }, { content: 2 }]);
  fs.writeFileSync(file, raw);
  assert.throws(() => openLightStore(file), /invalid memory/i);
  assert.equal(fs.readFileSync(file, "utf8"), raw);
  fs.writeFileSync(file, JSON.stringify([{ id: "a", content: "keep" }]));
  const store = openLightStore(file);
  try { assert.equal(store.records().length, 1); } finally { store.close(); }
});

test("an abrupt exit retains acknowledged memories and rolls back a partial write", sqlite, t => {
  const file = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { openLightStore } from ${JSON.stringify(new URL("../src/light-store.js", import.meta.url).href)};
    const store = openLightStore(process.argv[1]);
    store.insert({ id: "safe", content: "saved" });
    store.db.exec("BEGIN IMMEDIATE");
    store.insert({ id: "torn", content: "uncommitted" });
    process.kill(process.pid, "SIGKILL");
  `, file], { timeout: 15000 });
  assert.notEqual(child.status, 0);
  const store = openLightStore(file);
  try { assert.deepEqual(store.records().map(m => m.id), ["safe"]); } finally { store.close(); }
});

test("a rejected write is never visible to recall", sqlite, t => {
  const file = fixture(t);
  const memory = createLocalMemory({ file });
  const second = openLightStore(file);
  second.db.exec("CREATE TRIGGER reject BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  second.close();
  assert.throws(() => memory.remember({ content: "rejected" }), /disk full/);
  assert.deepEqual(memory.search({ query: "rejected" })[1].results, []);
  memory.close();
});

test("cloud upgrade transfers SQLite rows once and retries only failed batches", sqlite, async t => {
  const { importOffline } = await import("../src/cli.js");
  const file = fixture(t);
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 501 }, (_, id) =>
    ({ id: String(id), content: "invoice " + id, project_id: "billing" }))));
  const store = openLightStore(file);
  store.close();
  const batches = [];
  const options = { file, local: {}, out() {}, async requestFn(api, route, { json }) {
    batches.push(json.memories);
    return { ok: batches.length !== 2, status: 500 };
  } };
  const creds = { api_url: "https://api.test", api_key: "fixture" };
  await assert.rejects(importOffline(creds, options), /500 of 501/);
  assert.equal(hasPendingMemories(file), true);
  assert.equal(await importOffline(creds, options), 1);
  assert.equal(hasPendingMemories(file), false);
  assert.equal(await importOffline(creds, options), 0);
  assert.deepEqual(batches.map(b => b.length), [500, 1, 1]);
  assert.equal(batches[2][0].content, "invoice 500");
  assert.equal(batches[2][0].project_id, "billing");
});

test("a runtime downgrade refuses offline startup and preserves the SQLite database", {
  skip: sqlite.skip || !process.allowedNodeEnvironmentFlags.has("--no-experimental-sqlite"),
}, t => {
  const home = path.dirname(fixture(t));
  const file = path.join(home, ".memro", "local-memory.sqlite");
  const store = openLightStore(file);
  store.insert({ id: "kept", content: "private decision" });
  store.close();
  const before = fs.readFileSync(file);
  const child = spawnSync(process.execPath, ["--no-experimental-sqlite", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { serve, createLocalMemory } from ${JSON.stringify(new URL("../src/local.js", import.meta.url).href)};
    assert.throws(() => createLocalMemory(), { code: "sqlite_required" });
    await assert.rejects(serve({ port: 0, cloud: null }), { code: "sqlite_required" });
  `], { env: { ...process.env, HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_KEYCHAIN: "off",
    MEMRO_LOCAL_PORT: "0", MEMRO_API_KEY: "", MEMRO_API_URL: "" }, timeout: 15000, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.existsSync(path.join(home, ".memro", "local-memory.json")), false);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("migration checks the row count before committing or renaming the source", sqlite, t => {
  const file = fixture(t);
  const store = openLightStore(file);
  store.insert({ content: "already here" });
  store.db.exec("CREATE TRIGGER ignore_note BEFORE INSERT ON notes BEGIN SELECT RAISE(IGNORE); END");
  store.close();
  const raw = '[{"content":"keep me"}]';
  fs.writeFileSync(file, raw);
  assert.throws(() => openLightStore(file), /count/i);
  assert.equal(fs.readFileSync(file, "utf8"), raw);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(lightDatabase(file));
  try { db.exec("DROP TRIGGER ignore_note"); } finally { db.close(); }
  const retry = openLightStore(file);
  try { assert.deepEqual(retry.records().map(r => r.content), ["already here", "keep me"]); }
  finally { retry.close(); }
});

test("two concurrent migrations keep one copy and accept the other writer's verified backup", sqlite, async t => {
  const { Worker } = await import("node:worker_threads");
  const file = fixture(t);
  const raw = '[{"id":"one","content":"東京"},{"id":"two","content":"test"}]';
  fs.writeFileSync(file, raw);
  const barrier = new SharedArrayBuffer(4);
  const module = new URL("../src/light-store.js", import.meta.url).href;
  // Both imports have committed before either process tries the Windows rename.
  const run = () => new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { workerData: { file, barrier, moduleURL } } = require("node:worker_threads");
      const fs = require("node:fs");
      const ready = new Int32Array(barrier);
      const rename = fs.renameSync;
      fs.renameSync = (src, dst) => {
        if (src === file) {
          Atomics.add(ready, 0, 1);
          Atomics.notify(ready, 0);
          if (Atomics.wait(ready, 0, 1, 10000) === "timed-out") throw Error("second migration did not arrive");
        }
        rename(src, dst);
      };
      import(moduleURL).then(({ openLightStore }) => openLightStore(file).close());
    `, { eval: true, workerData: { file, barrier, moduleURL: module } });
    worker.once("error", reject);
    worker.once("exit", code => code ? reject(Error("worker exited " + code)) : resolve());
  });
  await Promise.all([run(), run()]);
  assert.equal(fs.readFileSync(file + ".migrated", "utf8"), raw);
  assert.equal(fs.existsSync(file), false);
  const store = openLightStore(file);
  try { assert.deepEqual(store.records(), JSON.parse(raw)); } finally { store.close(); }
});

test("a missing migration source with an unrelated backup is not a completed rename", sqlite, t => {
  const file = fixture(t);
  const raw = '[{"content":"new history"}]';
  fs.writeFileSync(file, raw);
  fs.writeFileSync(file + ".migrated", "[]");
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (src, dst) => {
    if (src !== file) return rename(src, dst);
    rename(src, file + ".moved");
    throw Object.assign(Error("missing source"), { code: "ENOENT" });
  });
  assert.throws(() => openLightStore(file), { code: "ENOENT" });
  mock.mock.restore();
  assert.equal(fs.readFileSync(file + ".migrated", "utf8"), "[]");
  fs.renameSync(file + ".moved", file);
  const store = openLightStore(file);
  try { assert.deepEqual(store.records(), JSON.parse(raw)); } finally { store.close(); }
  const alternate = fs.readdirSync(path.dirname(file)).find(n => n.startsWith("local-memory.json.migrated."));
  assert.equal(fs.readFileSync(path.join(path.dirname(file), alternate), "utf8"), raw);
});
