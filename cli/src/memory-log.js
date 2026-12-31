// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const digest = (prior, seq, bytes) => createHash("sha256")
  .update("memro/notes/v1\0").update(prior, "hex").update(String(seq) + "\0").update(bytes).digest("hex");

// Read a consistent snapshot of either coordinator's store. No memory text,
// keys, export flags or vector data go into the receipt database.
export function audit(dir, { append = false, anchor } = {}) {
  const { DatabaseSync } = require("node:sqlite");
  const file = path.join(dir, "memory-log.sqlite");
  if (!fs.existsSync(file) && (!append || anchor)) throw Error("No log. Run initialize on a trusted snapshot.");
  const notes = new DatabaseSync(path.join(dir, "local-memory.sqlite"), { readOnly: true });
  let log;
  try {
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, "wx", 0o600));
    log = new DatabaseSync(file, { readOnly: !append });
    log.exec("PRAGMA busy_timeout=3000");
    if (append) log.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS receipts(seq INTEGER PRIMARY KEY, head TEXT NOT NULL)");
    else log.exec("BEGIN");
    const last = log.prepare("SELECT max(seq) AS last FROM receipts").get().last ?? 0;
    const read = log.prepare("SELECT head FROM receipts WHERE seq=?");
    const save = append && log.prepare("INSERT INTO receipts(seq, head) VALUES(?,?)");
    let head = "0".repeat(64), count = 0, added = 0, anchored = anchor === undefined;
    for (const { seq, record } of notes.prepare("SELECT seq, CAST(record AS BLOB) AS record FROM notes ORDER BY seq").iterate()) {
      head = digest(head, seq, record);
      if (seq <= last) {
        if (read.get(seq)?.head !== head) throw Error("Memory or receipt changed at sequence " + seq);
        if (head === anchor) anchored = true;
      } else {
        if (!append) throw Error("Found unlogged memory at sequence " + seq);
        save.run(seq, head);
        added++;
      }
      count++;
    }
    if (count !== log.prepare("SELECT count(*) AS n FROM receipts").get().n) throw Error("A logged memory is missing.");
    if (!anchored) throw Error("The trusted anchor is absent from this history.");
    log.exec("COMMIT");
    return { count, added, head: count ? head : null };
  } finally {
    log?.close(); // rolls back pending inserts on any mismatch
    notes.close();
  }
}
