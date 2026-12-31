// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startBlood } from "../test-support/blood.js";
import { createLocalMemory } from "../src/local.js";
import { lightDatabase, sqliteAvailable } from "../src/light-store.js";

// Synthetic strings only. Test the same inputs through both real write paths.
for (const engine of ["Node", "Blood"]) test(engine + " checks secrets before indexing or saving", {
  skip: engine === "Blood" && !process.env.MEMRO_BLOOD_TEST_BINARY,
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-scan-"));
  const dir = path.join(home, ".memro");
  const file = path.join(dir, "local-memory.json");
  const marker = path.join(dir, "scan-secrets");
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8 });
  });
  fs.mkdirSync(dir);
  let save, search;
  if (engine === "Blood") {
    const { port, token } = await startBlood(home, false, stops);
    assert.ok(port > 0 && port !== 47817);
    const call = async (route, body) => {
      const res = await fetch("http://127.0.0.1:" + port + route, {
        method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(5000),
      });
      return [res.status, await res.json()];
    };
    save = body => call("/memory", body);
    search = () => call("/search?query=canary");
  } else {
    const mem = createLocalMemory({ file });
    stops.push(() => mem.close());
    save = body => mem.remember(body);
    search = () => mem.search({ query: "canary", mode: "keyword" });
  }
  const sample = "A".repeat(20);
  assert.equal((await save({content: "example token=" + sample}))[0], 200);
  fs.writeFileSync(marker, "");
  for (const text of ["sk-", "memro_sk_", "ghp_", "github_pat_", "xoxb-", "AKIA", "Bearer\t",
    "api-key = ", "access_token\": \"", "password=", "-----BEGIN OPENSSH PRIVATE KEY-----"]) {
    const [code, body] = await save({ content: "canary 水 " + text + sample });
    assert.equal(code, 400, text);
    assert.match(body.message, /Possible secret/);
    assert.equal(JSON.stringify(body).includes(sample), false);
  }
  for (const key of ["saved_by", "memory_type", "project_id"]) {
    assert.equal((await save({ content: "canary", [key]: "ghp_" + sample }))[0], 400);
  }
  assert.deepEqual((await search())[1].results, []);
  assert.equal((await save({ content: "Discuss API_KEY=$EXAMPLE and task-abcdef0123456789" }))[0], 200);
  if (sqliteAvailable()) {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(lightDatabase(file), {readOnly:true});
    try {
      assert.equal(db.prepare("SELECT count(*) n FROM notes").get().n, 2);
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally { db.close(); }
  }
});
