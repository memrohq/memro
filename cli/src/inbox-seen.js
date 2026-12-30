// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { memroHome } from "./home.js";

export const seenFile = (session, home = memroHome()) =>
  path.join(home, ".memro", "hooks", `seen-${String(session).replace(/[^\w-]/g, "_")}.json`);

export const readSeen = (session, home = memroHome()) => {
  try {
    const value = JSON.parse(fs.readFileSync(seenFile(session, home), "utf8"));
    return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
  } catch { return []; }
};

// Hooks for the same session can overlap. Hold the lock across the entire
// synchronous read/modify/write, or leave the messages for the next event.
export function withReceiptLock(file, update, deferred) {
  const lock = file + ".lock";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code === "EEXIST") {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 60_000) fs.unlinkSync(lock);
      } catch { /* already released */ }
    }
    return deferred;
  }
  try { return update(); }
  finally {
    try { fs.unlinkSync(lock); } catch { /* best effort */ }
  }
}
