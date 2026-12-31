// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openLightStore, sqliteAvailable } from "../src/light-store.js";
import { audit } from "../src/memory-log.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-log-"));
  const store = openLightStore(path.join(dir, "local-memory.json"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  for (const content of ["sensitive one", "two"]) store.insert({ content });
  return { dir, store, run: options => audit(dir, options) };
}

test("new notes need receipts, export flags and vectors leave the audited record intact", { skip: !sqliteAvailable() }, t => {
  const { dir, store, run } = fixture(t);
  assert.throws(() => run(), /initialize/);
  const first = run({ initialize: true });
  assert.equal(first.added, 2);
  assert.equal(run().head, first.head);
  store.db.exec("UPDATE notes SET exported=1");
  assert.equal(run().head, first.head);
  store.insert({ content: "three" });
  assert.throws(() => run(), /unlogged/);
  const next = run({ append: true, anchor: first.head });
  assert.equal(next.added, 1);
  assert.notEqual(next.head, first.head);
  assert.throws(() => run({ anchor: "0".repeat(64) }), /anchor/);
  assert.ok(!fs.readFileSync(path.join(dir, "memory-log.sqlite")).includes("sensitive one"));
});

for (const sql of ["UPDATE notes SET record='{}' WHERE seq=1", "DELETE FROM notes WHERE seq=2"])
  test("never extends a changed history " + sql, { skip: !sqliteAvailable() }, t => {
    const { store, run } = fixture(t);
    run({ initialize: true });
    store.db.exec(sql);
    assert.throws(() => run({ append: true }), /changed|missing/);
  });

test("a pinned receipt detects joint truncation even when the remaining prefix is valid", { skip: !sqliteAvailable() }, async t => {
  const { dir, store, run } = fixture(t);
  const { head } = run({ initialize: true });
  const log = new (await import("node:sqlite")).DatabaseSync(path.join(dir, "memory-log.sqlite"));
  try { log.exec("DELETE FROM receipts WHERE seq=2"); } finally { log.close(); }
  store.db.exec("DELETE FROM notes WHERE seq=2");
  assert.throws(() => run({ anchor: head }), /anchor/);
  assert.throws(() => run({ initialize: true }), /EEXIST/);
});

test("a failed initialization can retry without removing an existing log", { skip: !sqliteAvailable() }, t => {
  const { store, run, dir } = fixture(t);
  store.db.exec("ALTER TABLE notes RENAME TO unavailable");
  assert.throws(() => run({ initialize: true }), /no such table/);
  assert.equal(fs.existsSync(path.join(dir, "memory-log.sqlite")), false);
  store.db.exec("ALTER TABLE unavailable RENAME TO notes");
  const first = run({ initialize: true });
  assert.throws(() => run({ initialize: true }), /EEXIST/);
  assert.equal(run().head, first.head);
});

test("a brief writer lock does not stop the watcher's append pass", { skip: !sqliteAvailable() }, async t => {
  const { dir, run } = fixture(t);
  const { Worker } = await import("node:worker_threads");
  const { once } = await import("node:events");
  const first = run({ initialize: true });
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new (require("node:sqlite").DatabaseSync)(workerData);
    db.exec("BEGIN EXCLUSIVE");
    parentPort.postMessage("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 200);
  `, { eval: true, workerData: path.join(dir, "local-memory.sqlite") });
  const exit = once(worker, "exit");
  try {
    await once(worker, "message");
    assert.equal(run({ append: true }).head, first.head);
  } finally { await exit; }
});
