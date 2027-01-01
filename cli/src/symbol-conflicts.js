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
      for (const [use,definition,kind,callerFile] of caller.uses) {
        if (callerFile && callerFile === definition) continue;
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
      // Older binaries ignore the fourth (open caller) column.
      if (Array.isArray(rows) && !rows.length && cards[0].uses.some(u => u.length === 4)) return nodeConflicts(cards);
      if (Array.isArray(rows) && rows.every(row => Array.isArray(row) && row.length===5 &&
        row.every(part=>typeof part==="string") && ["high","low"].includes(row[4]))) return rows;
    }
  } catch { /* absent binary or unsupported data, fall back to Node */ }
  return nodeConflicts(cards);
}

// Agent-supplied text is bounded and kept on one line. This advisory must
// never replace a lease refusal or cause the caller to skip a normal claim.
export function symbolWarnings(active, session, live = []) {
  const clean = value => String(value).replace(/[^a-zA-Z0-9_:.@/+~-]/g,"?").slice(0,120);
  // Uses follow edit order, then held-file order. Attribute results only
  // to calls that consume them, using the same rule as the matcher.
  const hits = matchLocal(live).map(row => {
    const [author, , name, file] = row;
    const part = live.find(c=>c.who===author)?.changes.find(d=>d[0]===name && d[1]===file)?.[3];
    const index = live[0].uses.findIndex(([n,f,kind,caller]) =>
      n===name && f===file && caller!==f && (part!=="result" || kind==="call"));
    return { row, index, target: live[0].uses[index]?.[3] };
  });
  hits.sort((a,b) => a.index - b.index);
  const rows = hits.map(h=>h.row);
  const seen = new Set(rows.map(row => JSON.stringify(row.slice(0,4))));
  if (rows.length < 3) {
    for (const row of matchLocal(evidence(active,session))) {
      if (!seen.has(JSON.stringify(row.slice(0,4)))) rows.push(row);
      if (rows.length >= 3) break;
    }
  }
  return rows.slice(0,3).map(([author,caller,name,file,rank],i) => {
    const target = hits[i]?.target;
    return "Memro possible contract conflict (" + rank + "): " + clean(author) + " changed " +
      clean(name) + (file ? " in " + clean(file) : "") + " used by " + clean(caller) +
      (target ? " in " + clean(target) : "") + ". Verify the caller before landing.";
  });
}

// Supplement committed evidence only for a currently claimed definition.
// Read the caller in this checkout. Never open a path supplied by a peer,
// execute repository code, or publish the source in an agent heartbeat.
export async function liveCallers(active, session, {top, repo, files}) {
  const cards = evidence(active, session);
  if (cards.length < 2 || cards[0].repo !== repo || !path.isAbsolute(top)) return [];
  const held = new Map(), now = Date.now();
  for (const c of active) {
    if (!c.session_id || !c.resource?.startsWith(repo + "/") ||
        (c.expires_at && !(Date.parse(c.expires_at) > now))) continue;
    if (!held.has(c.session_id)) held.set(c.session_id,new Set());
    held.get(c.session_id).add(c.resource.slice(repo.length + 1));
  }
  const [self,...others] = cards;
  self.uses = [];
  for (const peer of others) {
    peer.uses = [];
    peer.changes = peer.changes.filter(([,file,,part]) =>
      ["arguments","result"].includes(part) && held.get(peer.who)?.has(file));
  }
  if (!others.some(c => c.changes.length)) return [];
  const { symbolParsers } = await import("./symbols.js");
  const { usedInTree } = await import("./symbol-uses.js");
  const deadline = Date.now() + 60;
  const root = fs.realpathSync(top);
  // An optional index lookup must not spend the 80 direct path probes
  // shared by the current edit and the session's other held files.
  const known = new Map(), forwarded = new Map();
  const forwardTree = { has: file => !!safe(file, forwarded, 32) };
  function safe(file, cache = known, limit = 80) {
    if (cache.has(file)) return cache.get(file);
    if (cache.size >= limit || Date.now() >= deadline || !file || file.length > 1024 || /[:\\\x00-\x1f]/.test(file) ||
        file.split("/").some(p => !p || p === ".." || p === "." || p.startsWith("."))) return false;
    cache.set(file, false); // count rejected links too
    let full = root;
    try {
      for (const part of file.split("/")) {
        full = path.join(full,part);
        if (fs.lstatSync(full).isSymbolicLink()) return false;
      }
      if (!fs.statSync(full).isFile()) full = false;
    } catch { full = false; }
    cache.set(file,full);
    return full;
  }
  function readSource(file) {
    if (!safe(file) || Date.now() >= deadline) return;
    let fd, source;
    try {
      fd = fs.openSync(safe(file), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 65536) return;
      const data = Buffer.alloc(stat.size);
      if (fs.readSync(fd,data,0,stat.size,0) === stat.size) source = data.toString("utf8");
    } catch { /* a caller may move during an edit */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    return source;
  }
  const modules = new Map();
  let scanned = 0;
  const targets = new Set([...files,...(held.get(session) || [])]);
  for (const file of targets) {
    if (scanned >= 8 || self.uses.length >= 200 || Date.now() >= deadline) break;
    if (!/\.(?:[cm]?[jt]sx?|pyi?)$/i.test(file) || !safe(file)) continue;
    const source = readSource(file);
    if (!source || source.includes("\0")) continue;
    scanned++;
    try {
      const rows = await usedInTree({ files:[{file,patch:null}], tree:{has:name=>!!safe(name)}, forwardTree,
        read:async paths => {
          const result = new Map([[file, source]]);
          for (const name of paths) {
            if (name === file) continue;
            if (modules.size < 8 && !modules.has(name)) modules.set(name, readSource(name));
            result.set(name, modules.get(name));
          }
          return result;
        }, parsers:symbolParsers, deadline });
      for (const r of rows) {
        if (r.defined_in) self.uses.push([r.name,r.defined_in,r.kind,r.file]);
        if (self.uses.length >= 200) break;
      }
    } catch { /* retain earlier callers if this file exhausted the deadline */ }
  }
  return cards;
}
