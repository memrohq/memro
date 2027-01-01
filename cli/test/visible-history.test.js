// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "../src/child.js";
import { createLocalMemory } from "../src/local.js";
import { lightDatabase, openLightStore, pendingTransfer, sqliteAvailable } from "../src/light-store.js";

const sqlite = { skip: !sqliteAvailable() };
const request = { query: "orchard", project_id: "shop" };

function fixture(t, mode = "delete", now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visible-history-"));
  let memory;
  t.after(async () => {
    await memory?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });
  const file = path.join(dir, "local-memory.json");
  const db = openLightStore(file);
  try { assert.equal(db.db.prepare("PRAGMA journal_mode=" + mode).get().journal_mode, mode); }
  finally { db.close(); }
  memory = createLocalMemory({ file, now });
  const note = { project_id: "shop", content: "orchard planting plan", save_id: randomUUID() };
  const [status, { id }] = memory.remember(note);
  assert.equal(status, 200);
  const rules = path.join(dir, "context-policy.json");
  fs.writeFileSync(rules, JSON.stringify({ project: "shop", audience: "public", labels: { [id]: "public" } }));
  const visible = expected => {
    for (const method of ["search", "context"]) {
      const [code, result] = memory[method](request);
      assert.equal(code, 200);
      assert.deepEqual(result.results.map(r => r.id), expected, method);
    }
  };
  return { file, id, memory, note, rules, visible };
}

for (const mode of ["delete", "wal"]) {
  test("another process changes visible notes without restarting the reader (" + mode + ")", sqlite, t => {
    const { file, memory, visible, id } = fixture(t, mode);
    visible([id]);
    for (const end of ["ROLLBACK", "COMMIT"]) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(process.argv[1]);
        db.exec("BEGIN IMMEDIATE; DELETE FROM notes; ${end}");
        db.close();
      `, lightDatabase(file)], { timeout: 15000 });
      assert.equal(child.status, 0, child.stderr?.toString());
      visible(end === "ROLLBACK" ? [id] : []);
    }
    const [status, result] = memory.remember({ content: "orchard gate", project_id: "shop" });
    assert.equal(status, 200);
    assert.equal(result.stored, 1);
    assert.deepEqual(memory.search(request)[1].results.map(r => r.id), [result.id]);
  });
}

test("export removes visible notes but preserves keyed receipts and newer saves", sqlite, t => {
  const { file, memory, visible, id, note } = fixture(t);
  visible([id]);
  const transfer = pendingTransfer(file);
  try {
    memory.remember({ content: "invoice retention", project_id: "shop" });
    transfer.acknowledge(1);
  } finally { transfer.close(); }
  visible([]);
  const [, replay] = memory.remember(note);
  assert.ok(replay.replayed && replay.id === id && replay.stored === 1);
  assert.equal(memory.search({ ...request, query: "invoice" })[1].results.length, 1);
});

test("revocation during ranking suppresses the response", sqlite, t => {
  let revoke;
  const { rules, memory, id, visible } = fixture(t, "delete", () => { revoke?.(); return Date.now(); });
  visible([id]);
  revoke = () => fs.writeFileSync(rules, JSON.stringify({ project: "shop", audience: "public", labels: { [id]: "hidden" } }));
  assert.deepEqual(memory.context(request)[1].results, []);
});

test("missing or replaced database cannot serve old notes or accept a detached write", sqlite, t => {
  const { file, memory, visible, id } = fixture(t);
  visible([id]);
  const database = lightDatabase(file);
  try { fs.renameSync(database, database + ".old"); }
  catch (error) {
    if (!["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
    return t.skip("OS prevents renaming an open SQLite database");
  }
  assert.equal(memory.search(request)[0], 503);
  const other = openLightStore(file);
  other.close();
  assert.equal(memory.search(request)[0], 503);
  assert.deepEqual(memory.context(request)[1].results, []);
  assert.equal(memory.remember({ content: "lost write" })[0], 503);
});
