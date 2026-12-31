// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { localProfile } from "../../cli/src/light-model.js";
import { openLightStore } from "../../cli/src/light-store.js";

export function unit(x) {
  const data = new Float32Array(localProfile.dims);
  data[0] = x;
  data[1] = Math.sqrt(1 - x*x);
  return data;
}

export function seed(dir, size, temporal = false) {
  const store = openLightStore(path.join(dir, "local-memory.json"));
  try {
    const add = store.db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?)");
    const { model, version, dims } = localProfile;
    store.db.exec("BEGIN");
    for (let i = 0; i < size; ++i) {
      const note = {
        id: "n"+i, project_id: i%20 === 1 ? "" : "p"+(i%10),
        content: i === 0 ? "two wheels and pedals" : "build ticket"+i+" test runner group"+(i%7),
        created_at: new Date(Date.UTC(2025, 0, 1) + i*1000).toISOString(),
      };
      if (i === 10) note.is_superseded = true;
      if (i === 30) note.replaces = "n20";
      if (temporal && i === 40) note.valid_until = "2024-01-01T00:00:00Z";
      const seq = store.insert(note);
      if (i === 5) store.db.prepare("UPDATE notes SET exported=1 WHERE seq=?").run(seq);
      const vec = unit([0, 5, 10, 20].includes(i) ? 1 : (i*37%997)/1100);
      if (temporal && i === 60) continue;
      add.run(seq, model, temporal && i === 50 ? "stale" : version, dims, "ready",
        Buffer.from(vec.buffer, 0, temporal && i === 70 ? 12 : vec.byteLength));
    }
    store.db.exec("COMMIT");
  } finally { store.close(); }
}

// Use the real worker, queue, index and ranker, substituting just the query
// embedding in a disposable copy. No provider, downloads or model timing.
export function syntheticNode(home) {
  const src = path.join(home, "src");
  fs.cpSync(new URL("../../cli/src/", import.meta.url), src, {recursive:true});
  fs.writeFileSync(path.join(home, "package.json"), '{"type":"module"}');
  const file = path.join(src, "light-worker.js");
  const worker = fs.readFileSync(file, "utf8");
  const marker = "const embed = await createEmbedder(config, dir);";
  assert.equal(worker.split(marker).length, 2);
  fs.writeFileSync(file, worker.replace(marker,
    "const embed = async () => Float32Array.of(1, ...Array(383).fill(0));"));
  fs.writeFileSync(path.join(home, ".memro", "light-search.json"),
    JSON.stringify({provider:"local", model:localProfile.model}));
  return pathToFileURL(path.join(src, "local.js")).href;
}

export function snapshot(dir, size, acknowledged) {
  const db = new DatabaseSync(path.join(dir, "local-memory.sqlite"), {readOnly:true});
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const hash = createHash("sha256");
    for (const row of db.prepare("SELECT * FROM notes WHERE seq<=? ORDER BY seq").iterate(size))
      hash.update(JSON.stringify(row));
    for (const {embedding, ...rest} of db.prepare("SELECT * FROM vectors ORDER BY seq").iterate())
      hash.update(JSON.stringify(rest)).update(embedding);
    const saved = new Map();
    for (const {record} of db.prepare("SELECT record FROM notes WHERE seq>? AND exported=0").iterate(size)) {
      const row = JSON.parse(record);
      assert.ok(!saved.has(row.id));
      saved.set(row.id, row);
    }
    for (const [id, content] of acknowledged) {
      assert.equal(saved.get(id)?.content, content);
      assert.equal(saved.get(id)?.project_id, "p0");
    }
    return hash.digest("hex");
  } finally { db.close(); }
}
