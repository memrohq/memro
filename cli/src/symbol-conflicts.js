// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "./child.js";
import { memroHome } from "./home.js";

// Input is the capped projection published by symbol-status.js. Do not send
// task text, source code or full claim objects to the optional matcher.
function dependency(d) {
  if (/^(column|route|env|table):/.test(d.name)) return "schema";
  if (d.previous_name || d.previous_file || d.removed || d.renamed ||
      d.changes?.some(c => ["removed","unexported","renamed","moved"].includes(c))) return "binding";
  if (d.changes?.includes("parameters")) return "arguments";
  if (d.changes?.includes("return_type")) return "result";
  return "shape";
}

export function evidence(active, session) {
  const cards = [];
  for (const claim of active) {
    const s = claim.status, who = claim.session_id;
    if (!who || claim.resource !== "agents/" + who || !s?.repo || !s.branch ||
        ["finished","stopped","crashed"].includes(s.state)) continue;
    const changed = Array.isArray(s.changed_symbols) ? s.changed_symbols : [];
    const used = Array.isArray(s.used_symbols) ? s.used_symbols : [];
    const changes = changed.slice(0,200).filter(d => d?.name && (d.contract_changed || d.previous_name || d.removed || d.renamed)).map(d =>
      [d.previous_name || d.name, d.previous_file || d.file || "", !d.previous_name && !d.previous_file &&
        !d.removed && !d.renamed && /^[a-f0-9]{32}$/.test(d.contract_id || "") ? d.contract_id : "", dependency(d)]);
    const uses = used.slice(0,200).filter(u => u?.name).map(u => [u.name, u.file || "", u.kind || ""]);
    cards.push({who, repo:s.repo, id:claim.repo_id || s.repo_id || "", branch:s.branch,
      head:s.symbol_snapshot || "", changes, uses});
  }
  const self = cards.find(c => c.who === session);
  if (!self) return [];
  return [self, ...cards.filter(c => c.who !== session && c.repo === self.repo && c.branch !== self.branch &&
    (!c.head || c.head !== self.head) && (!self.id || !c.id || c.id === self.id))];
}

export function nodeConflicts(cards) {
  const out = [];
  function check(source, caller) {
    const same = new Set(caller.changes.map(row => JSON.stringify(row.slice(0,3))));
    const seen = new Set();
    for (const [name,file,id,part] of source.changes) {
      const key = JSON.stringify([name,file]);
      if (seen.has(key) || id && same.has(JSON.stringify([name,file,id]))) continue;
      let rank = 0;
      for (const [use,definition,kind] of caller.uses) {
        if (name !== use) continue;
        if (part !== "schema") {
          if (!file || file !== definition || !kind) continue;
          if (part !== "binding" && kind === "import") continue;
          if (part === "result" && kind === "statement") continue;
          if (["result","arguments"].includes(part) && ["type","field"].includes(kind)) continue;
        }
        rank = Math.max(rank, file && definition || /^(column|table|route|env):/.test(name) ? 2 : 1);
      }
      if (rank) {
        out.push([source.who,caller.who,name,file,rank === 2 ? "high" : "low"]);
        seen.add(key);
      }
    }
  }
  for (const other of cards.slice(1)) {
    check(cards[0], other);
    check(other, cards[0]);
  }
  return out;
}

export function matchLocal(cards, file = path.join(memroHome(), ".memro", "bin",
  process.platform === "win32" ? "memro-conflicts.exe" : "memro-conflicts")) {
  if (cards.length < 2) return [];
  try {
    if (fs.lstatSync(file).isFile()) {
      const raw = execFileSync(file, [], { input:JSON.stringify(cards), encoding:"utf8", timeout:150,
        maxBuffer:1048576, env:{SystemRoot:process.env.SystemRoot}, stdio:["pipe","pipe","ignore"] });
      const rows = JSON.parse(raw);
      if (Array.isArray(rows) && rows.every(row => Array.isArray(row) && row.length===5 &&
        row.every(part=>typeof part==="string") && ["high","low"].includes(row[4]))) return rows;
    }
  } catch { /* absent binary or unsupported data, fall back to Node */ }
  return nodeConflicts(cards);
}

// Agent-supplied text is bounded and kept on one line. This advisory must
// never replace a lease refusal or cause the caller to skip a normal claim.
export function symbolWarnings(active, session) {
  const clean = value => String(value).replace(/[^a-zA-Z0-9_:.@/+~-]/g,"?").slice(0,120);
  return matchLocal(evidence(active,session)).slice(0,3).map(([author,caller,name,file,rank]) =>
    "Memro possible contract conflict (" + rank + "): " + clean(author) + " changed " +
    clean(name) + (file ? " in " + clean(file) : "") + " used by " + clean(caller) + ". Verify the caller before landing.");
}
