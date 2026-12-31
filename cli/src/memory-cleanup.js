// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const require = createRequire(import.meta.url);
const view = dir => path.join(dir, "memory-compact.sqlite");

// Only classify explicit opposing rules. A link asks for review and never
// chooses a winner. Unknown metadata stays part of the duplicate key.
function classify(text) {
  const match = /^(always|never) use ([^\r\n]{1,200})$/i.exec(text);
  return match ? [match[2].trim().replace(/[.!]$/, ""), match[1].toLowerCase() === "always" ? 1 : -1] : [null, 0];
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
    for (const { seq, record } of source.prepare("SELECT seq,record FROM notes WHERE exported=0 ORDER BY seq").iterate()) {
      const { id, created_at, ...fields } = JSON.parse(record);
      if (typeof id !== "string" || typeof fields.content !== "string") throw Error("Invalid note at sequence " + seq);
      const k = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
      const raw = Buffer.from(record);
      const old = now - Date.parse(created_at) > 30 * 86400000;
      const data = old && raw.length >= 512 ? deflateRawSync(raw) : raw;
      const packed = data.length < raw.length;
      card.run(k, fields.project_id || "", id, Number(packed), packed ? data : raw, ...classify(fields.content));
      link.run(seq, k, id);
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
