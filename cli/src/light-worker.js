// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { createEmbedder, profileFor } from "./light-model.js";
import { searchableContent } from "./local-search.js";
import { vectorIndex } from "./light-vectors.js";
import fs from "node:fs";

const { database, dir, config, configFile, sequences } = workerData;
const db = new DatabaseSync(database);
db.exec("PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
const { model, version, dims } = profileFor(config);
const embed = await createEmbedder(config, dir);
const load = db.prepare(`SELECT n.record,v.embedding,v.dims FROM notes n
 LEFT JOIN vectors v ON v.seq=n.seq AND v.model=? AND v.version=? AND v.status='ready'
 WHERE n.seq=? AND n.exported=0`);
const write = db.prepare(`INSERT INTO vectors(seq,model,version,dims,status,embedding)
 VALUES(?,?,?,?,'ready',?) ON CONFLICT(model,version,seq) DO UPDATE SET
 dims=excluded.dims,status='ready',embedding=excluded.embedding`);

// One inference at a time. Prioritize live searches and new notes over old
// history. A provider failure leaves the original notes usable by keyword.
// Keep the same coordinate as the keyword index. Work backwards through
// the initial snapshot so the last session becomes searchable first.
// Newly appended rows have their own queue and never extend this cursor.
let vectors, cursor = sequences.length, busy = false, failureCount = 0, retry, indexed = 0;
const failed = new Set();
const flag = db.prepare(`INSERT INTO vectors(seq,model,version,dims,status)
 VALUES(?,?,?,?,'failed') ON CONFLICT(model,version,seq) DO UPDATE SET status='failed'`);
const queries = [], recent = [], deferred = [];
function stillSelected() {
  try { return JSON.stringify(JSON.parse(fs.readFileSync(configFile, "utf8"))) === JSON.stringify(config); }
  catch { return false; }
}
async function indexOne(i) {
  const seq = sequences[i];
  const row = load.get(model, version, seq);
  if (!row) return;
  let v;
  if (row.embedding && row.embedding.byteLength === row.dims * 4 && (!dims || dims === row.dims)) {
    v = new Float32Array(row.embedding.buffer.slice(row.embedding.byteOffset, row.embedding.byteOffset + row.embedding.byteLength));
  } else {
    if (!stillSelected()) return process.exit(0);
    v = await embed(searchableContent(JSON.parse(row.record).content));
    write.run(seq, model, version, v.length, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  }
  vectors ??= vectorIndex(v.length);
  vectors.put(i, v);
  indexed++;
}

async function drain() {
  if (busy) return;
  busy = true;
  try {
    while (queries.length || recent.length || cursor > 0 || deferred.length) {
      if (queries.length && !(workerData.cached && cursor > 0)) {
        const { id, query, deadline } = queries.shift();
        // A timed-out search has already returned keywords. Do not send a
        // stale query to an external provider or delay the next live request.
        if (deadline && Date.now() >= deadline) {
          parentPort.postMessage({ id, fallback: "timeout" });
          continue;
        }
        try {
          if (!stillSelected()) return process.exit(0);
          const scores = await vectors?.scores(await embed(query, true));
          parentPort.postMessage({ id, scores }, scores ? [scores.buffer] : []);
        } catch { parentPort.postMessage({ id, fallback: "provider" }); }
        continue;
      }
      if (retry) return;
      const i = recent.length ? recent.pop() : cursor > 0 ? --cursor : deferred.pop();
      try {
        await indexOne(i);
        failureCount = 0;
      } catch {
        // Give each failed note one retry behind unseen history. Back off
        // globally on provider outages, but let newer notes make progress.
        try { flag.run(sequences[i], model, version, dims || 0); } catch { /* DB busy */ }
        if (!failed.has(i)) { failed.add(i); deferred.push(i); }
        retry = setTimeout(() => { retry = null; drain(); }, Math.min(60000, 1000 * 2 ** failureCount++));
        return;
      }
      // Yield between records so a long import cannot starve a search.
      await new Promise(resolve => setImmediate(resolve));
    }
    parentPort.postMessage({ ready: true, count: indexed, length: sequences.length });
  } finally { busy = false; }
}
parentPort.on("message", message => {
  if (message.seq) {
    sequences.push(message.seq);
    recent.push(sequences.length - 1);
  } else queries.push(message);
  drain();
});
drain();
