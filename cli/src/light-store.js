// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

// Account commands must load on Node 18 without importing node:sqlite.
const require = createRequire(import.meta.url);
export const sqliteMessage = "Update Node to 22.13 or newer with node:sqlite enabled to use offline memory. Account mode supports Node 18 or newer.";
export function sqliteAvailable() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) return false;
  try { return typeof require("node:sqlite").DatabaseSync === "function"; }
  catch { return false; }
}
export function requireSqlite() {
  if (!sqliteAvailable()) throw Object.assign(Error(sqliteMessage), { code: "sqlite_required" });
}

// Older callers passed the JSON path. Normalize it only at the store boundary.
export const lightDatabase = file => file.endsWith(".sqlite") ? file : file.replace(/(\.json)?$/, ".sqlite");
const legacyFile = file => lightDatabase(file).replace(/\.sqlite$/, ".json");
export const needsMigration = file => fs.existsSync(legacyFile(file));

const digestOf = data => createHash("sha256").update(data).digest("hex");
function migrate(db, file, insert) {
  let data;
  try { data = fs.readFileSync(file); }
  catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const digest = digestOf(data);
  let rows;
  try { rows = JSON.parse(data.toString("utf8")); } catch { /* Never print private JSON in syntax errors. */ }
  if (!Array.isArray(rows)) throw Error("Invalid memory history. Original file preserved.");
  db.exec("BEGIN IMMEDIATE");
  try {
    // The marker and all rows commit together. A restart between commit and
    // rename cannot import the same source twice.
    if (db.prepare("INSERT OR IGNORE INTO imports(digest) VALUES(?)").run(digest).changes) {
      const count = db.prepare("SELECT count(*) AS n FROM notes");
      const before = count.get().n;
      for (const row of rows) {
        if (typeof row?.content !== "string") throw Error("Invalid memory row. Original file preserved.");
        insert(row);
      }
      if (count.get().n - before !== rows.length) throw Error("Memory count mismatch. Original file preserved.");
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  const backup = file + ".migrated";
  const alternate = backup + "." + digest;
  const target = fs.existsSync(backup) ? alternate : backup;
  try {
    if (digestOf(fs.readFileSync(file)) !== digest) throw Error("Memory history changed during migration. Original file preserved.");
    if (target === alternate && fs.existsSync(target) && digestOf(fs.readFileSync(target)) !== digest) {
      throw Error("Memory backup already exists with different contents. Original file preserved.");
    }
    fs.renameSync(file, target);
  } catch (error) {
    // Another CLI can commit and rename this same snapshot while we wait
    // for SQLite. A missing source alone is not evidence of a safe backup.
    if (error.code !== "ENOENT" || fs.existsSync(file) ||
        ![backup, alternate].some(name => fs.existsSync(name) && digestOf(fs.readFileSync(name)) === digest)) throw error;
  }
}

// Overlay the end of a reviewed duplicate's validity at read time. Neither
// source records nor the sequence numbers backing vector/receipt rows change.
export function visibleRecordsSQL(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_merges'").get()) {
    return "SELECT seq, record FROM notes WHERE exported=0 ORDER BY seq";
  }
  return `SELECT n.seq, CASE WHEN m.older IS NULL THEN n.record ELSE
    json_set(n.record,'$.valid_until',m.merged_at,'$.merged_into',m.newer) END AS record
    FROM notes n LEFT JOIN memory_merges m ON m.older=json_extract(n.record,'$.id')
    WHERE n.exported=0 ORDER BY n.seq`;
}

export function openLightStore(file) {
  requireSqlite();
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
    if (needsMigration(database)) migrate(db, legacyFile(database), insert);
    const sequences = [];
    const records = (offsets = sequences) => {
      offsets.length = 0;
      return db.prepare(visibleRecordsSQL(db)).all().map(row => {
        offsets.push(row.seq);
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
  if (!needsMigration(file) && !fs.existsSync(lightDatabase(file))) return null;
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
  if (needsMigration(file)) return true;
  if (!fs.existsSync(lightDatabase(file))) return false;
  if (!sqliteAvailable()) return true; // Keep the archive untouched until transfer is supported.
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(lightDatabase(file), { readOnly: true });
  try { return Boolean(db.prepare("SELECT 1 FROM notes WHERE exported=0 LIMIT 1").get()); }
  finally { db.close(); }
}

// Do not open the writable store for a status check. It may migrate legacy
// notes, and it creates an empty database on an untouched installation.
export function lightCoverage(file, { model, version, dims }) {
  const database = lightDatabase(file);
  if (!fs.existsSync(database)) return null;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=3000");
    return db.prepare(`SELECT count(*) AS total,
      count(*) FILTER (WHERE v.status='ready' AND v.dims>0 AND (? IS NULL OR v.dims=?)
        AND length(v.embedding)=4*v.dims) AS ready,
      count(*) FILTER (WHERE v.status='failed') AS failed
      FROM notes n LEFT JOIN vectors v ON v.seq=n.seq AND v.model=? AND v.version=?
      WHERE n.exported=0`).get(dims ?? null, dims ?? null, model, version);
  } finally { db.close(); }
}

// A separate SQLite transaction serializes both engines without holding the
// notes database open across requests. OS locks disappear on crash.
export function acquireWriter(dir) {
  const file = path.join(dir, "local-writer.sqlite");
  requireSqlite();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(file, "a", 0o600));
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    // The companion database is never written. Reserve its sole writer
    // slot without upgrading to EXCLUSIVE: two simultaneous openers can
    // each hold a shared lock and both fail that upgrade with SQLITE_BUSY.
    db.exec("BEGIN IMMEDIATE");
    return () => db.close();
  } catch (cause) {
    db.close();
    throw Error("Another coordinator holds the local writer lock. Stop it before switching.", { cause });
  }
}
