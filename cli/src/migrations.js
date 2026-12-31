// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const MAX = 999_999_999_999;
const label = s => typeof s === "string" && s.trim() && Buffer.byteLength(s) <= 200;
const prefix = n => Number.isSafeInteger(n) && n >= 1 && n <= MAX;

function save(file, rows) {
  const temp = file + "." + randomUUID();
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(rows));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    if (process.platform !== "win32") {
      const dir = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  } finally { fs.rmSync(temp, {force:true}); }
}

// Offline only. The coordinator holds the profile's writer lock. Keep the
// entire read/check/replace synchronous and reload from disk on every request.
// Ordinary file release and cleanup must never consume a migration lease.
export function migrationRequest(dir, body, now = Date.now()) {
  const { action, stream, session_id, lease_id, ttl_seconds = 900 } = body ?? {};
  let n = body?.number;
  const claim = action === "claim" || action === "reserve";
  if (!label(stream) || !label(session_id) || !prefix(n) ||
      !Number.isInteger(ttl_seconds) || ttl_seconds < 1 || ttl_seconds > 7200 ||
      (!claim && !["renew","release","merge"].includes(action))) {
    return [400, { message:"invalid migration request" }];
  }
  const file = path.join(dir, "local-migrations.json");
  try {
    let rows;
    try { rows = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; rows = []; }
    const slots = new Map();
    rows = rows.filter(row => {
      if (!label(row.stream) || !prefix(row.number) || typeof row.merged !== "boolean" ||
          !Number.isSafeInteger(row.expires) || (!row.merged && (!label(row.lease_id) || !label(row.session_id)))) {
        throw Error("Invalid migration ledger");
      }
      if (!row.merged && row.expires <= now) return false;
      if (row.stream === stream) {
        if (slots.has(row.number)) throw Error("Duplicate migration number");
        slots.set(row.number, row);
      }
      return true;
    });
    if (action === "claim") {
      // A lost reply followed by a lower slot becoming free must not give
      // the same planner a second generation on another number.
      const own = [...slots.values()].find(r => !r.merged && r.session_id === session_id);
      if (own) n = own.number;
      while (!own && slots.has(n)) {
        if (n === MAX) return [409, { message:"migration numbers exhausted" }];
        n++;
      }
    }
    let row = slots.get(n);
    const reply = { number:n };
    if (claim) {
      if (!row) {
        row = { stream, number:n, session_id, lease_id:randomUUID(), expires:now+ttl_seconds*1000, merged:false };
        rows.push(row);
      } else if (row.merged || row.session_id !== session_id) {
        return [200, { ...reply, granted:false, merged:row.merged }];
      }
    } else {
      if (!row || row.merged || row.session_id !== session_id || row.lease_id !== lease_id) {
        return [409, { message:"stale migration lease" }];
      }
      if (action === "renew") row.expires = now+ttl_seconds*1000;
      else if (action === "merge") {
        Object.assign(row, { merged:true, expires:0, session_id:"", lease_id:"" });
        reply.merged = true;
      } else {
        rows.splice(rows.indexOf(row),1);
        reply.released = true;
      }
    }
    if (claim || action === "renew") {
      Object.assign(reply, { granted:true, lease_id:row.lease_id, expires_at:new Date(row.expires).toISOString() });
    }
    save(file, rows);
    return [200, reply];
  } catch { return [503, { message:"Cannot verify or save the migration ledger. Check disk space and permissions." }]; }
}
