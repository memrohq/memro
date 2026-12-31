// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { createEmbedder, modelDir, profileFor } from "./light-model.js";
import { lightDatabase, sqliteAvailable } from "./light-store.js";
import { searchableContent } from "./local-search.js";

// Recompute an installed model's vectors without starting a coordinator or
// asking the normal worker to discard a usable index. Only the final copy
// needs a write lock on the notes database.
export async function rebuildLight(file, progress = () => {}) {
  if (!sqliteAvailable()) throw Error("Use Node with node:sqlite to rebuild the Light index.");
  const root = path.dirname(file);
  const settings = path.join(root, "light-search.json");
  let saved, config;
  try {
    saved = fs.readFileSync(settings, "utf8");
    config = JSON.parse(saved);
  } catch { throw Error("Cannot read Light search settings. Run memro connect first."); }
  if (!["local", "ollama"].includes(config?.provider)) {
    throw Error("Rebuild requires an installed on-device model or local Ollama. No notes were sent.");
  }
  const { model, version, dims } = profileFor(config);
  const database = lightDatabase(file);
  if (fs.existsSync(file)) throw Error("Run memro recall first to import the existing local notes.");
  if (!fs.existsSync(database)) return { count: 0 };
  const checkSettings = () => {
    if (fs.readFileSync(settings, "utf8") !== saved) throw Error("Light search settings changed. Rebuild cancelled.");
  };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(database);
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL");
    // Notes are immutable. Bound the work at the last note present at start.
    // Later saves keep their normal worker and any vectors it has written.
    const { end, total } = db.prepare("SELECT max(seq) AS end, count(*) AS total FROM notes WHERE exported=0").get();
    if (!total) return { count: 0 };
    const embed = await createEmbedder(config, modelDir(root, config.provider === "local" ? model : undefined))
      .catch(error => {
        if (error.code === "ENOENT") throw Error("Local model files are missing. Run memro connect to restore them.");
        throw error;
      });
    // Connection-local staging is dropped on failure, cancellation or crash.
    db.exec("CREATE TEMP TABLE rebuilt (seq INTEGER PRIMARY KEY, embedding BLOB NOT NULL)");
    const next = db.prepare("SELECT seq, record FROM notes WHERE seq>? AND seq<=? AND exported=0 ORDER BY seq LIMIT 1");
    const stage = db.prepare("INSERT INTO rebuilt VALUES (?,?)");
    let width = dims, cursor = 0, done = 0;
    progress(done, total);
    for (;;) {
      const row = next.get(cursor, end);
      if (!row) break;
      checkSettings();
      let text;
      try { text = searchableContent(JSON.parse(row.record).content); }
      catch { throw Error("Unreadable local note. Rebuild cancelled."); }
      const vector = await embed(text);
      width ??= vector.length;
      if (vector.length !== width) throw Error("Embedding dimensions changed during rebuild.");
      stage.run(row.seq, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
      cursor = row.seq;
      progress(++done, total);
    }
    db.exec("BEGIN IMMEDIATE");
    let count;
    try {
      checkSettings();
      // Recheck exports under the lock. Never replace another revision's
      // vectors or put a note back into the index after an account upgrade.
      count = db.prepare(`INSERT INTO vectors(seq,model,version,dims,status,embedding)
        SELECT r.seq,?,?,?,'ready',r.embedding FROM rebuilt r JOIN notes n ON n.seq=r.seq
        WHERE n.exported=0
        ON CONFLICT(model,version,seq) DO UPDATE SET
          dims=excluded.dims, status='ready', embedding=excluded.embedding`).run(model, version, width ?? 0).changes;
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    // The active coordinator watches the settings file. Invalidate its
    // in-memory scores without overwriting a simultaneous provider change.
    try {
      const now = new Date();
      fs.utimesSync(settings, now, now);
    } catch { return { count, restart: true }; }
    return { count };
  } finally { db.close(); }
}
