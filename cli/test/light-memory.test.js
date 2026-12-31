// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "../src/child.js";
import { hasPendingMemories, lightDatabase, openLightStore, sqliteAvailable } from "../src/light-store.js";
import { createLocalMemory } from "../src/local.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-light-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "local-memory.json");
}

const sqlite = { skip: !sqliteAvailable() };

test("migration keeps every field and is idempotent across a crash before rename", sqlite, t => {
  const file = fixture(t);
  const records = [{ id: "a", content: "東京", saved_by: "codex:abc", project_id: "shop" },
    { id: "b", content: "payment", replaces: "a", session_id: "old" }];
  const raw = JSON.stringify(records);
  fs.writeFileSync(file, raw);
  const first = openLightStore(file);
  assert.deepEqual(first.records(), records);
  first.close();
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(file + ".migrated", "utf8"), raw);
  fs.writeFileSync(file, raw);
  const reopened = openLightStore(file);
  try { assert.deepEqual(reopened.records(), records); } finally { reopened.close(); }
  if (process.platform !== "win32") assert.equal(fs.statSync(lightDatabase(file)).mode & 0o077, 0);
});

test("a bad legacy row rolls back migration and preserves the original", sqlite, t => {
  const file = fixture(t);
  const raw = JSON.stringify([{ id: "a", content: "keep" }, { content: 2 }]);
  fs.writeFileSync(file, raw);
  assert.throws(() => openLightStore(file), /invalid memory/i);
  assert.equal(fs.readFileSync(file, "utf8"), raw);
  fs.writeFileSync(file, JSON.stringify([{ id: "a", content: "keep" }]));
  const store = openLightStore(file);
  try { assert.equal(store.records().length, 1); } finally { store.close(); }
});

test("an abrupt exit retains acknowledged memories and rolls back a partial write", sqlite, t => {
  const file = fixture(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { openLightStore } from ${JSON.stringify(new URL("../src/light-store.js", import.meta.url).href)};
    const store = openLightStore(process.argv[1]);
    store.insert({ id: "safe", content: "saved" });
    store.db.exec("BEGIN IMMEDIATE");
    store.insert({ id: "torn", content: "uncommitted" });
    process.kill(process.pid, "SIGKILL");
  `, file], { timeout: 15000 });
  assert.notEqual(child.status, 0);
  const store = openLightStore(file);
  try { assert.deepEqual(store.records().map(m => m.id), ["safe"]); } finally { store.close(); }
});

test("a rejected write is never visible to recall", sqlite, t => {
  const file = fixture(t);
  const memory = createLocalMemory({ file });
  const second = openLightStore(file);
  second.db.exec("CREATE TRIGGER reject BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  second.close();
  assert.throws(() => memory.remember({ content: "rejected" }), /disk full/);
  assert.deepEqual(memory.search({ query: "rejected" })[1].results, []);
  memory.close();
});

test("cloud upgrade transfers SQLite rows once and retries only failed batches", sqlite, async t => {
  const { importOffline } = await import("../src/cli.js");
  const file = fixture(t);
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 501 }, (_, id) =>
    ({ id: String(id), content: "invoice " + id, project_id: "billing" }))));
  const store = openLightStore(file);
  store.close();
  const batches = [];
  const options = { file, local: {}, out() {}, async requestFn(api, route, { json }) {
    batches.push(json.memories);
    return { ok: batches.length !== 2, status: 500 };
  } };
  const creds = { api_url: "https://api.test", api_key: "fixture" };
  await assert.rejects(importOffline(creds, options), /500 of 501/);
  assert.equal(hasPendingMemories(file), true);
  assert.equal(await importOffline(creds, options), 1);
  assert.equal(hasPendingMemories(file), false);
  assert.equal(await importOffline(creds, options), 0);
  assert.deepEqual(batches.map(b => b.length), [500, 1, 1]);
  assert.equal(batches[2][0].content, "invoice 500");
  assert.equal(batches[2][0].project_id, "billing");
});

test("a runtime without SQLite cannot fork migrated notes and can still coordinate", {
  skip: sqlite.skip || !process.allowedNodeEnvironmentFlags.has("--no-experimental-sqlite"),
}, t => {
  const home = path.dirname(fixture(t));
  const file = path.join(home, ".memro", "local-memory.json");
  const store = openLightStore(file);
  store.insert({ id: "kept", content: "private decision" });
  store.close();
  const before = fs.readFileSync(lightDatabase(file));
  const child = spawnSync(process.execPath, ["--no-experimental-sqlite", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { serve, createLocalMemory, memoryFile } from ${JSON.stringify(new URL("../src/local.js", import.meta.url).href)};
    const server = await serve({ port: 0, cloud: null });
    try {
      const url = "http://127.0.0.1:" + server.port;
      const headers = { Authorization: "Bearer " + server.token };
      const active = await fetch(url + "/coordination/active", { headers });
      assert.equal(active.status, 200);
      await active.json();
      for (const [route, options] of [["/search?query=decision", {}],
        ["/memory", { method: "POST", body: JSON.stringify({ content: "wrong store" }) }]]) {
        const res = await fetch(url + route, { headers, ...options });
        assert.equal(res.status, 503);
        const detail = await res.json();
        assert.equal(detail.code, "sqlite_required");
        assert.ok(detail.message.includes("Node 22.13"));
        assert.doesNotMatch(detail.message, /private decision/);
      }
      // Fresh legacy installs retain keyword search. Stop serving the stale
      // snapshot if a newer Node creates a SQLite database while we run.
      const file = memoryFile().replace("local-memory.json", "legacy.json");
      const legacy = createLocalMemory({ file });
      assert.equal(legacy.remember({ content: "apples" })[0], 200);
      assert.equal(legacy.search({ query: "apples" })[1].results.length, 1);
      const before = fs.readFileSync(file);
      fs.writeFileSync(file.slice(0, -5) + ".sqlite", "");
      assert.equal(legacy.remember({ content: "pears" })[0], 503);
      assert.equal(legacy.search({ query: "apples" })[0], 503);
      assert.deepEqual(fs.readFileSync(file), before);
      legacy.close();
    } finally { server.close(); }
  `], { env: { ...process.env, HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_KEYCHAIN: "off",
    MEMRO_API_KEY: "", MEMRO_API_URL: "" }, timeout: 15000, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(lightDatabase(file)), before);
  const reopened = openLightStore(file);
  try { assert.deepEqual(reopened.records().map(row => row.id), ["kept"]); } finally { reopened.close(); }
});
