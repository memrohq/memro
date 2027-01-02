// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { memroHome } from "./home.js";
import { acquireWriter, sqliteAvailable, visibleRecordsSQL } from "./light-store.js";

const fields = new Set(["id","importance","importance_reason","content","memory_type","project_id","saved_by","saved_via","created_at","session_id"]);

// Suggest only a complete keyword match. Keep order for short phrases and
// retain repeated words and numbers. Confirmation is required even for exact text.
function key(row, project) {
  if (!row || row.project_id !== project || typeof row.id !== "string" || !row.id ||
      typeof row.content !== "string" || typeof row.memory_type !== "string" ||
      Object.keys(row).some(k => !fields.has(k))) return;
  const words = row.content.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  if (!words.length || words.length > 128) return;
  if (words.length >= 5) words.sort();
  return JSON.stringify([row.memory_type,words]);
}

function pairs(rows, project) {
  const latest = new Map(), ids = new Set(), candidates = [];
  for (const {record} of rows) {
    const row = JSON.parse(record);
    if (ids.has(row.id)) throw Error("Ambiguous memory ID. No merge attempted.");
    ids.add(row.id);
    const group = key(row,project);
    if (!group) continue;
    latest.set(group,row);
    candidates.push([group,row]);
  }
  return candidates.flatMap(([group,older]) => {
    const newer = latest.get(group);
    return newer === older || older.importance === 3 ? [] : [{older,newer}];
  });
}

export async function duplicates(args) {
  const [project, flag, older, newer] = args;
  if (!project || project.length > 200 || !(args.length === 1 ||
      (args.length === 4 && flag === "--confirm" && older && newer && older !== newer))) {
    throw Error("Usage: memro duplicates <project-id> [--confirm <older-id> <newest-id>]");
  }
  const dir = path.join(memroHome(),".memro");
  const file = path.join(dir,"local-memory.sqlite");
  const creds = JSON.parse(fs.readFileSync(path.join(dir,"credentials.json"),"utf8"));
  if (creds.mode !== "local" || creds.api_key || creds.local_stack || process.env.MEMRO_API_KEY ||
      !fs.existsSync(file) || !sqliteAvailable()) throw Error("Requires an offline SQLite profile.");
  const { DatabaseSync } = await import("node:sqlite");
  const unlock = flag ? acquireWriter(dir) : () => {};
  let db;
  try {
    db = new DatabaseSync(file,{readOnly: !flag});
    if (flag) db.exec("PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; BEGIN IMMEDIATE");
    const review = pairs(db.prepare(visibleRecordsSQL(db)).all(),project);
    if (!flag) return console.log(JSON.stringify(review));
    if (!review.some(p => p.older.id === older && p.newer.id === newer)) {
      throw Error("No current duplicate pair matches. Preview again.");
    }
    // Keep note bytes and receipts immutable. Only the visibility overlay
    // changes, in the same SQLite transaction as the second eligibility check.
    db.exec("CREATE TABLE IF NOT EXISTS memory_merges(older TEXT PRIMARY KEY,newer TEXT NOT NULL,merged_at TEXT NOT NULL)");
    db.prepare("INSERT INTO memory_merges VALUES(?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run(older,newer);
    db.exec("COMMIT");
    console.log(JSON.stringify({older,newer}));
  } finally {
    try { db?.close(); } finally { unlock(); }
  }
}
