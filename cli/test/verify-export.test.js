// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openLightStore, sqliteAvailable } from "../src/light-store.js";
import { audit, verifyExport } from "../src/memory-log.js";

const options = { skip: !sqliteAvailable() };
const script = fileURLToPath(new URL("../src/memory-log.js", import.meta.url));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-export-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, "export.json");
  const log = path.join(dir, "memory-log.sqlite");
  const store = openLightStore(path.join(dir, "local-memory.json"));
  const rows = [
    { content: 'private },{ "quoted" \\ 水', metadata: { nested: [{ value: "}" }] } },
    { content: "second", project_id: "p" }, { content: "third" },
  ];
  try {
    store.insert(rows[0]);
    const prefix = audit(dir, { initialize: true }).head;
    store.insert(rows[1]);
    store.insert(rows[2]);
    const { head } = audit(dir, { append: true, anchor: prefix });
    fs.writeFileSync(file, JSON.stringify(rows));
    return { dir, file, log, rows, head, prefix };
  } finally { store.close(); }
}

test("verify-export checks a detached JSON array with no note store and writes nothing", options, t => {
  const { dir, file, log, head } = fixture(t);
  fs.unlinkSync(path.join(dir, "local-memory.sqlite"));
  const snapshot = () => fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name))]);
  const before = snapshot();
  const result = spawnSync(process.execPath, [script, "verify-export", file, log, head], {
    encoding: "utf8", cwd: dir, env: { ...process.env, HOME: dir, USERPROFILE: dir, MEMRO_HOME: dir, MEMRO_KEYCHAIN: "off" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { count: 3, head });
  assert.deepEqual(snapshot(), before);
});

test("reject missing, reordered, extra, changed or re-encoded records and non-final anchors", options, t => {
  const { file, log, rows, head, prefix } = fixture(t);
  for (const invalid of [undefined, "", "no", prefix, "0".repeat(64)]) {
    assert.throws(() => verifyExport(file, log, invalid), /head/);
  }
  for (const changed of [[], rows.slice(1), rows.slice(0, 2), [...rows].reverse(), [...rows, rows[2]],
    [rows[0], rows[0], rows[2]], [rows[0], { ...rows[1], project_id: "changed" }, rows[2]]]) {
    fs.writeFileSync(file, JSON.stringify(changed));
    assert.throws(() => verifyExport(file, log, head), /export|receipt/i);
  }
  fs.writeFileSync(file, JSON.stringify(rows).replace("second", "\\u0073econd"));
  assert.throws(() => verifyExport(file, log, head), /receipt/i);
});

test("reject a missing or changed receipt and truncation of both files", options, async t => {
  const { file, log, rows, head } = fixture(t);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(log);
  try {
    db.exec("DELETE FROM receipts WHERE seq=3");
    fs.writeFileSync(file, JSON.stringify(rows.slice(0, 2)));
    assert.throws(() => verifyExport(file, log, head), /head/);
    db.exec("UPDATE receipts SET head='wrong' WHERE seq=2");
    assert.throws(() => verifyExport(file, log, head), /receipt/i);
    db.exec("DELETE FROM receipts WHERE seq=1");
    assert.throws(() => verifyExport(file, log, head), /receipt/i);
  } finally { db.close(); }
});

test("malformed exports fail without printing records or creating a missing log", options, t => {
  const { dir, file, log, head } = fixture(t);
  const missing = path.join(dir, "absent.sqlite");
  assert.throws(() => verifyExport(file, missing, head));
  assert.equal(fs.existsSync(missing), false);
  for (const invalid of ['{"content":"private"}', '[{"content":"private"}', '[null]', '[{}]', Buffer.from([0xff])]) {
    fs.writeFileSync(file, invalid);
    assert.throws(() => verifyExport(file, log, head), e => /Invalid export/.test(e.message) && !e.message.includes("private"));
  }
});

test("outer whitespace is unbound and a stale head cannot authorize a valid extension", options, t => {
  const { file, log, rows, head, prefix } = fixture(t);
  fs.writeFileSync(file, "[\n" + rows.map(row => JSON.stringify(row)).join(",\n") + "\n]\n");
  assert.deepEqual(verifyExport(file, log, head), { count: 3, head });
  assert.throws(() => verifyExport(file, log, prefix), /final head/);
});

test("WAL-mode receipts are refused before SQLite can create sidecars", options, async t => {
  const { dir, file, log, head } = fixture(t);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(log);
  try { db.exec("PRAGMA journal_mode=WAL"); } finally { db.close(); }
  const before = fs.readdirSync(dir).sort();
  assert.throws(() => verifyExport(file, log, head), /WAL/);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
});
