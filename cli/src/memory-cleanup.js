// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { memroHome } from "./home.js";
import { execFileSync } from "./child.js";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const require = createRequire(import.meta.url);
const view = dir => path.join(dir, "memory-compact.sqlite");

// Only classify explicit opposing rules. A link asks for review and never
// chooses a winner. Unknown metadata stays part of the duplicate key.
function stances(lines, binary) {
  if (binary && path.isAbsolute(binary)) {
    try {
      const result = JSON.parse(execFileSync(binary, [], {
        input: JSON.stringify(lines), encoding: "utf8", timeout: 2000, maxBuffer: 8192,
        stdio: ["pipe", "pipe", "ignore"], env: { SystemRoot: process.env.SystemRoot },
      }));
      if (Array.isArray(result) && result.length === lines.length &&
          result.every(s => ["+", "-", ""].includes(s))) return result;
    } catch { /* Fall back to the local classifier. */ }
  }
  return lines.map(line => line.startsWith("always use ") ? "+" : line.startsWith("never use ") ? "-" : "");
}

function* batches(rows) {
  let batch = [], size = 0;
  for (const row of rows) {
    const note = JSON.parse(row.record);
    if (typeof note?.id !== "string" || typeof note.content !== "string") throw Error("Invalid note at sequence " + row.seq);
    batch.push({ ...row, note });
    size += row.record.length;
    if (batch.length === 64 || size >= 131072) {
      yield batch;
      batch = [];
      size = 0;
    }
  }
  if (batch.length) yield batch;
}

function subject(text, sign) {
  const value = text.slice(sign === "+" ? 11 : 10).trim().replace(/[.!]$/, "").trim();
  if (!sign || !value || value.length > 200 || /[\r\n]/.test(text)) return [null, 0];
  return [value, sign === "+" ? 1 : -1];
}

export function compact(dir, now = Date.now()) {
  const { DatabaseSync } = require("node:sqlite");
  const source = new DatabaseSync(path.join(dir, "local-memory.sqlite"), { readOnly: true });
  let db;
  try {
    if (!fs.existsSync(view(dir))) fs.closeSync(fs.openSync(view(dir), "wx", 0o600));
    db = new DatabaseSync(view(dir));
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA cache_size=-2048; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS cards(k TEXT PRIMARY KEY, project TEXT, id TEXT, packed INTEGER, data BLOB, subject TEXT, stance INTEGER);
      CREATE INDEX IF NOT EXISTS by_subject ON cards(project,subject,stance);
      CREATE TABLE IF NOT EXISTS sources(seq INTEGER PRIMARY KEY, k TEXT, id TEXT);
      CREATE INDEX IF NOT EXISTS original ON sources(k,seq);
      DELETE FROM cards; DELETE FROM sources;`);
    const card = db.prepare("INSERT OR REPLACE INTO cards VALUES(?,?,?,?,?,?,?)");
    const link = db.prepare("INSERT INTO sources VALUES(?,?,?)");
    const rows = source.prepare("SELECT seq,record FROM notes WHERE exported=0 ORDER BY seq").iterate();
    for (const batch of batches(rows)) {
      const prefixes = batch.map(r => r.note.content.slice(0, 11).toLowerCase());
      const signs = stances(prefixes, process.env.MEMRO_CLEANUP_BINARY);
      for (const [i, { seq, record, note }] of batch.entries()) {
        const { id, created_at, ...fields } = note;
        const k = createHash("sha256").update(JSON.stringify(note.importance === 3 ? { ...fields, id } : fields)).digest("hex");
        const raw = Buffer.from(record);
        const old = now - Date.parse(created_at) > 30 * 86400000;
        const data = old && raw.length >= 512 ? deflateRawSync(raw) : raw;
        const packed = data.length < raw.length;
        card.run(k, fields.project_id || "", id, Number(packed), packed ? data : raw, ...subject(fields.content, signs[i]));
        link.run(seq, k, id);
      }
    }
    const stats = db.prepare(`SELECT count(*) AS retained, (SELECT count(*) FROM sources)-count(*) AS merged,
      coalesce(sum(packed),0) AS compressed, (SELECT count(*) FROM cards a JOIN cards b
      ON a.project=b.project AND a.subject=b.subject AND a.stance=1 AND b.stance=-1) AS conflicts FROM cards`).get();
    db.exec("COMMIT");
    return { ...stats };
  } finally {
    db?.close();
    source.close();
  }
}

export function* readCompact(dir, project) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(view(dir), { readOnly: true });
  try {
    const sources = db.prepare("SELECT id FROM sources WHERE k=? ORDER BY seq");
    const opposed = db.prepare("SELECT id FROM cards WHERE project=? AND subject=? AND stance=? ORDER BY id");
    for (const row of db.prepare("SELECT * FROM cards WHERE project=? ORDER BY rowid").iterate(project)) {
      const data = row.packed ? inflateRawSync(row.data) : Buffer.from(row.data);
      yield { note: JSON.parse(data.toString()), sources: sources.all(row.k).map(r => r.id),
        opposes: opposed.all(project, row.subject, -row.stance).map(r => r.id) };
    }
  } finally { db.close(); }
}

// data_version is comparable only on the same connection. Sample before
// the snapshot so a concurrent write will be picked up on the next tick.
export function openWatcher(dir) {
  const { DatabaseSync } = require("node:sqlite");
  const source = new DatabaseSync(path.join(dir, "local-memory.sqlite"), { readOnly: true });
  let version, refreshed;
  return {
    tick(now = Date.now()) {
      const current = source.prepare("PRAGMA data_version").get().data_version;
      if (version === current && now - refreshed < 86400000 && fs.existsSync(view(dir))) return null;
      const stats = compact(dir, now);
      version = current;
      refreshed = now;
      return stats;
    },
    close: () => source.close(),
  };
}

async function main([action, project, ...extra]) {
  const dir = path.join(memroHome(), ".memro");
  if (action === "list" && project && !extra.length) {
    for (const row of readCompact(dir, project)) console.log(JSON.stringify(row));
  } else if (action === "compact" && project === undefined) {
    console.log(JSON.stringify(compact(dir)));
  } else if (action === "watch" && project === undefined) {
    const watcher = openWatcher(dir);
    try {
      for (;;) {
        const stats = watcher.tick();
        if (stats) console.log(JSON.stringify(stats));
        await delay(60000);
      }
    } finally { watcher.close(); }
  } else {
    throw Error("Usage: node memory-cleanup.js compact|watch|list <project_id>");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
