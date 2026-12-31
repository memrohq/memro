// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Bindings to the actual JS store, coordinator and node:sqlite. Blood supplies
// all cases and assertions. Never let a direct invocation open a user's store.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const home = process.env.MEMRO_HOME;
if (!home || home !== process.env.HOME || home !== process.env.USERPROFILE ||
    !path.basename(home).startsWith(".memro-interop-.blood-tmp-") ||
    process.env.MEMRO_LOCAL_PORT !== "0") throw Error("expected isolated test home");
const { openLightStore } = await import("../../cli/src/light-store.js");
const dir = path.join(home, ".memro");
const file = path.join(dir, "local-memory.sqlite");
const backup = path.join(dir, "local-memory.before-blood.sqlite");
const store = () => openLightStore(path.join(dir, "local-memory.json"));
const [, , op, arg, extra] = process.argv;
switch (op) {
  case "seed": {
    const s = store();
    if (arg !== "DELETE" && arg !== "WAL") throw Error("journal mode");
    s.db.exec("PRAGMA journal_mode=" + arg);
    const vector = s.db.prepare("INSERT INTO vectors VALUES (?,?,?,?,?,?)");
    for (const [id, content, archived, bits] of JSON.parse(extra)) {
      const seq = s.insert({ id, content, project_id: "demo", created_at: "2026-12-01T00:00:00.000Z" });
      if (archived) s.db.prepare("UPDATE notes SET exported=1 WHERE seq=?").run(seq);
      vector.run(seq, "model", "v1", 3, "ready", Buffer.from(bits,"hex"));
    }
    s.db.exec("INSERT INTO imports VALUES ('digest')");
    s.close();
    break;
  }
  case "serve":
    await (await import("../../cli/src/local.js")).serve({port: 0, cloud: null});
    break;
  case "backup": {
    const db = new DatabaseSync(file);
    db.prepare("VACUUM INTO ?").run(backup);
    db.close();
    break;
  }
  case "lock": {
    const db = new DatabaseSync(path.join(dir, "local-writer.sqlite"));
    try {
      db.exec("BEGIN EXCLUSIVE");
      console.log("acquired");
    } catch (e) {
      if (!/locked|busy/i.test(e.message)) throw e;
      console.log("busy");
    } finally { db.close(); }
    break;
  }
  case "ids": {
    const s = store();
    console.log(JSON.stringify(s.records().map(n => n.id)));
    s.close();
    break;
  }
  case "rows": {
    // A final writable SQLite connection cleans up the WAL index on Windows.
    const db = new DatabaseSync(arg === "backup" ? backup : file);
    try {
      for (const sql of JSON.parse(extra)) {
        for (const row of db.prepare(sql).all()) console.log(Object.values(row).join("|"));
      }
    } finally { db.close(); }
    break;
  }
  default: throw Error("unknown operation");
}
