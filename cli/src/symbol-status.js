// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Status reads only a bounded, projected cache. The detached process imports
// the scanners and reads Git objects. It never modifies a session or a lease.
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "./child.js";
import { memroHome } from "./home.js";

const LIMIT = 200;
const kinds = new Set(["function", "method", "class", "type", "interface", "constant"]);
// Schema, route and env contracts (#291) have namespaced names, not identifiers.
const contractKinds = new Set(["column", "table", "route", "env"]);
const contractName = name => typeof name === "string" && Buffer.byteLength(name) <= 160 &&
  /^(?:column|table|route|env):[\w./{}:-]+$/.test(name) && !/(?:memro_sk_|github_pat_|gh[pousr]_)/i.test(name);
const oid = id => typeof id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id);
const nameOK = name => typeof name === "string" && Buffer.byteLength(name) <= 120 &&
  /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name) && !/^(?:memro_sk_|github_pat_|gh[pousr]_)/i.test(name);
function relative(file) {
  if (typeof file !== "string" || Buffer.byteLength(file) > 240) return "";
  const value = file.replaceAll("\\", "/");
  if (/[:\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value)) return "";
  return value.split("/").some(p => !p || p === "." || p === ".." || p === "~") ? "" : value;
}

// Never spread parser records into status. In particular, used.file is the
// caller and used.defined_in is the only path we can publish for a use.
export function projectSymbols(changed, used) {
  const typed = process.env.MEMRO_FAST_CONFLICTS === "1";
  const parts = new Set(["parameters","return_type","type","modifiers","unexported","removed","renamed","moved"]);
  const roles = new Set(["call","statement","type","reference","field","import"]);
  const definitions = new Map(), uses = new Map();
  const seen = new Set(), ambiguous = new Set();
  for (const r of changed) {
    const file = relative(r?.file);
    const contract = contractKinds.has(r?.kind) && contractName(r?.name);
    if (!file || !(contract || (nameOK(r.name) && kinds.has(r.kind)))) continue;
    // Keep old aliases even when another receiver has the new name.
    const oldName = !contract && nameOK(r.previous_name) && r.previous_name !== r.name ? r.previous_name : "";
    const oldFile = contract ? "" : relative(r.previous_file);
    const moved = oldFile && oldFile !== file;
    if (oldName || moved) ambiguous.add(JSON.stringify([oldFile || file, oldName || r.name]));
    const key = JSON.stringify([file, r.kind, r.name, oldName, moved ? oldFile : ""]);
    const flag = typeof r.contract_changed === "boolean" ? r.contract_changed : null;
    const prior = definitions.get(key);
    // The matcher sees path and name, even when TypeScript merges a class
    // and an interface. Do this before truncation can hide the second row.
    if (!prior) {
      const identity = JSON.stringify([file, r.name]);
      if (seen.has(identity)) ambiguous.add(identity);
      seen.add(identity);
    }
    // Projection collapses methods with different receivers. An ambiguous
    // digest must stay absent even if another matching method follows.
    const id = !contract && !oldName && !moved && flag === true && typeof r.contract_id === "string" &&
      /^[a-f0-9]{32}$/.test(r.contract_id) && (!prior || prior.contract_id === r.contract_id) ? r.contract_id : "";
    if (prior && !id) delete prior.contract_id;
    if (!prior || flag === true || prior.contract_changed === null) {
      const changes = contract && Array.isArray(r.changes) ? r.changes.filter(c => typeof c === "string" && c.length <= 80).slice(0, 4)
        : typed && !contract && Array.isArray(r.changes) ? r.changes.filter(c => parts.has(c)).slice(0,8)
        : oldName ? ["renamed to " + r.name] : [];
      definitions.set(key, { name: r.name, kind: r.kind, file, contract_changed: flag, ...(id && { contract_id: id }), ...(changes.length && { changes }),
        ...(oldName && { previous_name: oldName }), ...(moved && { previous_file: oldFile }) });
    }
  }
  // Invalidate before the status cap can drop the rename or move itself.
  if (ambiguous.size) {
    for (const row of definitions.values()) {
      if (ambiguous.has(JSON.stringify([row.file, row.name]))) delete row.contract_id;
    }
  }
  for (const r of used) {
    if (!nameOK(r?.name) && !(contractKinds.has(r?.kind) && contractName(r?.name))) continue;
    const file = relative(r.defined_in);
    const kind = typed && (roles.has(r.kind) || contractKinds.has(r.kind)) ? r.kind : "";
    uses.set(JSON.stringify([file, r.name, kind]), { name: r.name, ...(file && { file }), ...(kind && { kind }) });
  }
  return {
    changed_symbols: [...definitions.values()].slice(0, LIMIT),
    changed_symbols_dropped: Math.max(0, definitions.size - LIMIT),
    used_symbols: [...uses.values()].slice(0, LIMIT),
    used_symbols_dropped: Math.max(0, uses.size - LIMIT),
  };
}

const cacheFile = (base, head) => path.join(memroHome(), ".memro", "symbols", process.env.MEMRO_FAST_CONFLICTS === "1" ? "typed-status-v2" : "status-v11", base + "-" + head + ".json");
const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
function cached(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(data.changed_symbols) || !Array.isArray(data.used_symbols)) return;
    const safe = projectSymbols(data.changed_symbols.slice(0, LIMIT),
      data.used_symbols.slice(0, LIMIT).map(r => ({ name: r?.name, defined_in: r?.file, kind: r?.kind })));
    safe.changed_symbols_dropped = count(data.changed_symbols_dropped);
    safe.used_symbols_dropped = count(data.used_symbols_dropped);
    return safe;
  } catch { /* cache miss */ }
}

// Hooks keep scanning off the critical path. Owners of short-lived homes
// can explicitly drain their own writers before removing the cache tree.
const scans = new Set();
export async function drainSymbolScans() {
  await Promise.all([...scans].map(child => new Promise(resolve => {
    child.once("close", resolve);
    child.ref();
  })));
}

function launch(cwd, mergeBase, head) {
  const env = { ...process.env };
  delete env.MEMRO_API_KEY;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--scan-symbols", mergeBase, head],
    { cwd, detached: true, stdio: "ignore", env });
  child.on("error", () => {}); // retry after the short lock expires
  scans.add(child);
  child.once("close", () => scans.delete(child));
  child.unref();
}

export function symbolStatus({ cwd, mergeBase, head, shared, start = launch }) {
  if (!shared || !oid(mergeBase) || !oid(head)) return {};
  if (mergeBase === head) return projectSymbols([], []);
  const file = cacheFile(mergeBase, head);
  const hit = cached(file);
  if (hit) {
    // A reviewer can have the same commit checked out under another branch.
    // Bind to the pinned cache key, never to an identifier from the cache body.
    const symbol_snapshot = createHash("sha256").update("memro-symbols-v1:" + head).digest("hex").slice(0, 32);
    return { ...hit, symbol_snapshot };
  }
  if (!start) return {};
  const lock = file + ".lock";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.unlinkSync(lock);
    fs.writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
    start(cwd, mergeBase, head);
  } catch { /* already scheduled or read-only home, never wait */ }
  return {};
}

async function scan(mergeBase, head) {
  if (!oid(mergeBase) || !oid(head)) return;
  const file = cacheFile(mergeBase, head), tmp = file + "." + process.pid;
  const deadline = Date.now() + 1500;
  const { changedSymbols, usedSymbols } = await import("./symbols.js");
  let failed = false;
  const options = { mergeBase, head, deadline, onFailure: () => { failed = true; } };
  const [changed, used] = await Promise.all([changedSymbols(process.cwd(), options), usedSymbols(process.cwd(), options)]);
  if (failed || Date.now() >= deadline) return; // leave lock as a short retry delay
  const data = JSON.stringify(projectSymbols(changed, used));
  if (Date.now() >= deadline) return;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.rmSync(file + ".lock", { force: true });
  } finally { fs.rmSync(tmp, { force: true }); }
}

if (process.argv[2] === "--scan-symbols" && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  scan(process.argv[3], process.argv[4]).catch(() => { process.exitCode = 1; });
}
