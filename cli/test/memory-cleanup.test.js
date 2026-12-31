// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { openLightStore, sqliteAvailable } from "../src/light-store.js";
import { compact, readCompact } from "../src/memory-cleanup.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-compact-"));
  const store = openLightStore(path.join(dir, "local-memory.json"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const add = (id, content, project_id = "repo", extra) => store.insert({ id, content, project_id, created_at: "2020-01-01", ...extra });
  return { dir, store, add };
}

test("compact view merges exact repeats, links opposing rules and isolates projects", { skip: !sqliteAvailable() }, t => {
  const { dir, store, add } = fixture(t);
  add("a", "Always use pnpm.");
  add("b", "Always use pnpm.");
  add("c", "Never use pnpm.");
  add("d", "Always use pnpm.", "another");
  add("e", "Always use pnpm.", "repo", { valid_until: "2026-01-01" });
  add("f", "private ".repeat(300));
  store.db.exec("UPDATE notes SET exported=1 WHERE seq=5");
  const before = store.records();
  const stats = compact(dir);
  assert.equal(stats.merged, 1);
  assert.equal(stats.compressed, 1);
  assert.equal(stats.conflicts, 1);
  const rows = [...readCompact(dir, "repo")];
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.find(r => r.note.id === "b").sources, ["a", "b"]);
  assert.deepEqual(rows.find(r => r.note.id === "c").opposes, ["b"]);
  assert.equal(rows.find(r => r.note.id === "f").note.content, "private ".repeat(300));
  assert.deepEqual(store.records(), before);
  assert.deepEqual(compact(dir), stats);
});

test("bad input rolls back the derived view and keeps the previous snapshot", { skip: !sqliteAvailable() }, t => {
  const { dir, store, add } = fixture(t);
  add("a", "first");
  compact(dir);
  store.db.exec("INSERT INTO notes(record) VALUES('malformed')");
  assert.throws(() => compact(dir));
  assert.equal([...readCompact(dir, "repo")][0].note.content, "first");
});

test("the watcher skips idle passes and refreshes on writes, exports and aging", { skip: !sqliteAvailable() }, async t => {
  const { dir, store, add } = fixture(t);
  const { openWatcher } = await import("../src/memory-cleanup.js");
  const now = Date.parse("2026-01-01");
  add("a", "long ".repeat(200), "repo", { created_at: "2025-12-03" });
  const watcher = openWatcher(dir);
  try {
    assert.equal(watcher.tick(now).compressed, 0);
    assert.equal(watcher.tick(now + 60000), null);
    assert.equal(watcher.tick(now + 2 * 86400000).compressed, 1);
    add("b", "Never use npm.");
    assert.equal(watcher.tick(now).retained, 2);
    store.db.exec("UPDATE notes SET exported=1 WHERE seq=1");
    assert.equal(watcher.tick(now).retained, 1);
    assert.deepEqual([...readCompact(dir, "repo")].map(r => r.note.id), ["b"]);
  } finally { watcher.close(); }
});

test("duplicate groups cross batches while metadata and ambiguous prose stay distinct", { skip: !sqliteAvailable() }, t => {
  const { dir, add } = fixture(t);
  add("a", "ALWAYS use pnpm!");
  for (let i = 0; i < 64; i++) add(String(i), "note " + i);
  add("b", "ALWAYS use pnpm!");
  add("c", "Never use pnpm.");
  add("d", "Never use pnpm.\nExcept on Mondays.");
  add("e", "ALWAYS use pnpm!", "repo", { tag: "other" });
  assert.deepEqual(compact(dir), { retained: 68, merged: 1, compressed: 0, conflicts: 2 });
  const rows = [...readCompact(dir, "repo")];
  assert.deepEqual(rows.find(r => r.note.id === "c").opposes, ["b", "e"]);
  assert.deepEqual(rows.find(r => r.note.id === "d").opposes, []);
});
