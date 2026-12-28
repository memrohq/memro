// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

// Loading the coordinator must still work on Node 18 and builds without SQLite.
const require = createRequire(import.meta.url);
export function sqliteAvailable() {
  try { return typeof require("node:sqlite").DatabaseSync === "function"; }
  catch { return false; }
}
export const lightDatabase = file => path.join(path.dirname(file), path.basename(file, ".json") + ".sqlite");

function migrate(db, file, insert) {
  if (!fs.existsSync(file)) return;
  const data = fs.readFileSync(file);
  const digest = createHash("sha256").update(data).digest("hex");
  const rows = JSON.parse(data.toString("utf8"));
  if (!Array.isArray(rows)) throw Error("Invalid memory history. Original file preserved.");
  db.exec("BEGIN IMMEDIATE");
  try {
    // The marker and all rows commit together. A restart between commit and
    // rename cannot import the same source twice.
    if (db.prepare("INSERT OR IGNORE INTO imports(digest) VALUES(?)").run(digest).changes) {
      for (const row of rows) {
        if (typeof row?.content !== "string") throw Error("Invalid memory row. Original file preserved.");
        insert(row);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  const backup = file + ".migrated";
  fs.renameSync(file, fs.existsSync(backup) ? backup + "." + digest : backup);
}

export function openLightStore(file) {
  const { DatabaseSync } = require("node:sqlite");
  const database = lightDatabase(file);
  fs.mkdirSync(path.dirname(database), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(database, "a", 0o600));
  const db = new DatabaseSync(database);
  try {
    db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS imports (digest TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS notes (
        seq INTEGER PRIMARY KEY, record TEXT NOT NULL, exported INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS vectors (
        seq INTEGER NOT NULL REFERENCES notes(seq) ON DELETE CASCADE,
        model TEXT NOT NULL, version TEXT NOT NULL, dims INTEGER NOT NULL,
        status TEXT NOT NULL, embedding BLOB,
        PRIMARY KEY (model, version, seq)
      );
    `);
    const add = db.prepare("INSERT INTO notes(record) VALUES(?)");
    const insert = item => add.run(JSON.stringify(item)).lastInsertRowid;
    migrate(db, file, insert);
    const sequences = [];
    const records = () => {
      sequences.length = 0;
      return db.prepare("SELECT seq, record FROM notes WHERE exported=0 ORDER BY seq").all().map(row => {
        sequences.push(row.seq);
        return JSON.parse(row.record);
      });
    };
    return { db, insert, records, sequences, close: () => db.close() };
  } catch (err) {
    db.close();
    throw err;
  }
}

// Keep the SQLite history as a local archive after an account upgrade.
// Mark only rows the server acknowledged. Concurrent saves have higher
// sequence numbers and stay pending for the next explicit import.
export function pendingTransfer(file) {
  if (!fs.existsSync(lightDatabase(file))) return null;
  if (!sqliteAvailable()) throw Error("Use a Node version with node:sqlite to transfer local memories.");
  const store = openLightStore(file);
  try {
    const rows = store.db.prepare("SELECT seq, record FROM notes WHERE exported=0 ORDER BY seq").all();
    return {
      memories: rows.map(row => JSON.parse(row.record)),
      acknowledge(end) {
        const seq = rows[Math.min(rows.length, end) - 1].seq;
        store.db.prepare("UPDATE notes SET exported=1 WHERE exported=0 AND seq<=?").run(seq);
      },
      close: store.close,
    };
  } catch (err) {
    store.close();
    throw err;
  }
}

export function hasPendingMemories(file) {
  if (fs.existsSync(file)) return true;
  if (!fs.existsSync(lightDatabase(file)) || !sqliteAvailable()) return false;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(lightDatabase(file), { readOnly: true });
  try { return Boolean(db.prepare("SELECT 1 FROM notes WHERE exported=0 LIMIT 1").get()); }
  finally { db.close(); }
}
