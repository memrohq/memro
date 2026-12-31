// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0


// This worker is loaded only by the explicit local search command.
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const {search} = require("./wasm-host.js");

function localSearch({file,project,query}) {
  if (!project.trim() || !query.trim() || project.length > 200 || query.length > 1024) throw Error("Invalid input");
  const {DatabaseSync} = require("node:sqlite");
  const db = new DatabaseSync(file,{readOnly:true,allowExtension:false});
  const notes = [];
  const replaced = new Set();
  const now = Date.now();
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    const rows = db.prepare("SELECT record FROM notes WHERE exported=0 ORDER BY seq DESC");
    for (const {record} of rows.iterate()) {
      const m = JSON.parse(record);
      if ((m.project_id && m.project_id !== project) || m.is_superseded || m.superseded_by || m.replaced_by ||
          m.inactive_reason || ["planned","cancelled"].includes(m.fact_status) ||
          Date.parse(m.valid_from)>now || Date.parse(m.valid_until)<=now || typeof m.content !== "string") continue;
      if (m.replaces && m.replaces!==m.id) replaced.add(JSON.stringify([m.project_id || "",m.replaces]));
      notes.push({id:m.id,scope:m.project_id || "",content:m.content});
    }
  } finally { db.close(); }
  const visible = notes.filter(n=>!replaced.has(JSON.stringify([n.scope,n.id])));
  let bytes;
  try { bytes = fs.readFileSync(path.join(__dirname,"search.wasm")); } catch { /* use JS */ }
  const {engine,ids} = search(bytes,query,visible.map(n=>n.content));
  return {engine,results:ids.map(i=>visible[i].content)};
}

if (parentPort) {
  try { parentPort.postMessage(localSearch(workerData)); }
  catch { parentPort.postMessage({error:true}); }
}
module.exports = {localSearch};
