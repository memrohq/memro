// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { memroHome } from "./home.js";
import { spawn } from "./child.js";

const require = createRequire(import.meta.url);
const receiptHash = (prior, seq, bytes) => createHash("sha256")
  .update("memro/notes/v1\0").update(prior, "hex").update(String(seq) + "\0").update(bytes).digest("hex");

// Read a consistent snapshot of either coordinator's store. No memory text,
// keys, export flags or vector data go into the receipt database.
export function audit(dir, { append = false, initialize = false, anchor } = {}) {
  const { DatabaseSync } = require("node:sqlite");
  const file = path.join(dir, "memory-log.sqlite");
  if (anchor !== undefined && !/^[a-f0-9]{64}$/.test(anchor)) throw Error("Invalid SHA-256 anchor.");
  if (!initialize && !fs.existsSync(file)) throw Error("No log. Run initialize on a trusted snapshot.");
  if (initialize && anchor !== undefined) throw Error("Cannot initialize against an existing anchor.");
  if (initialize) append = true;
  const notes = new DatabaseSync(path.join(dir, "local-memory.sqlite"), { readOnly: true });
  let log, discard = false;
  try {
    notes.exec("PRAGMA busy_timeout=3000");
    if (initialize) {
      const fd = fs.openSync(file, "wx", 0o600);
      discard = true;
      fs.closeSync(fd);
    }
    log = new DatabaseSync(file, { readOnly: !append });
    log.exec("PRAGMA busy_timeout=3000");
    log.exec(append ? "PRAGMA synchronous=FULL; BEGIN IMMEDIATE" : "BEGIN");
    if (initialize) log.exec("CREATE TABLE receipts(seq INTEGER PRIMARY KEY, head TEXT NOT NULL)");
    const last = log.prepare("SELECT max(seq) AS last FROM receipts").get().last ?? 0;
    const read = log.prepare("SELECT head FROM receipts WHERE seq=?");
    const save = append && log.prepare("INSERT INTO receipts(seq, head) VALUES(?,?)");
    let head = "0".repeat(64), count = 0, added = 0, anchored = anchor === undefined;
    for (const { seq, record } of notes.prepare("SELECT seq, CAST(record AS BLOB) AS record FROM notes ORDER BY seq").iterate()) {
      head = receiptHash(head, seq, record);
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
    discard = false;
    return { count, added, head: count ? head : null };
  } finally {
    log?.close(); // rolls back pending inserts on any mismatch
    notes.close();
    if (discard) fs.rmSync(file, { force: true });
  }
}

const script = fileURLToPath(import.meta.url);
async function main([action, anchor, ...extra]) {
  if (extra.length || !["initialize", "append", "verify", "watch"].includes(action)) {
    throw Error("Usage: node memory-log.js initialize|append|verify|watch [trusted-head]");
  }
  const dir = path.join(memroHome(), ".memro");
  const binary = process.env.MEMRO_LOG_WATCH_BINARY;
  if (action === "watch" && binary && path.isAbsolute(binary)) {
    const ran = await new Promise((resolve, reject) => {
      const child = spawn(binary, [process.execPath, script, ...(anchor ? [anchor] : [])], { stdio: "inherit" });
      const stop = () => child.kill();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      child.once("close", () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      });
      child.once("error", () => resolve(false));
      child.once("exit", code => code === 0 ? resolve(true) : reject(Error("Memory watcher stopped. Verify the log before restarting.")));
    });
    if (ran) return;
  }
  do {
    console.log(JSON.stringify(audit(dir, { initialize: action === "initialize", append: action !== "verify", anchor })));
    if (action !== "watch") break;
    await delay(60000);
  } while (true);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === script) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
