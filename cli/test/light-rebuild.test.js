// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "../src/child.js";
import { configureLight, lightSearchStatus } from "../src/light-search.js";
import { openLightStore, sqliteAvailable } from "../src/light-store.js";
import { rebuildLight } from "../src/light-rebuild.js";

const sqlite = { skip: !sqliteAvailable() };
const config = { provider: "ollama", model: "nomic-embed-text", digest: "fixture" };

function ollama(embed) {
  return async (url, options) => {
    if (url === "http://127.0.0.1:11434/api/tags") {
      return Response.json({ models: [{ name: "nomic-embed-text", digest: "fixture" }] });
    }
    if (url === "http://127.0.0.1:11434/api/show") return Response.json({ capabilities: ["embedding"] });
    if (url !== "http://127.0.0.1:11434/api/embed") throw Error("unexpected provider");
    return Response.json({ embeddings: [embed(JSON.parse(options.body).input)] });
  };
}

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-rebuild-"));
  const root = path.join(home, ".memro"), file = path.join(root, "local-memory.json");
  const store = openLightStore(file);
  t.after(() => {
    store.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await configureLight(root, config);
  const { db, insert } = store;
  insert({ content: "replaces 00000000-0000-0000-0000-000000000001: new rule" });
  insert({ content: "second" });
  const write = db.prepare("INSERT INTO vectors VALUES(?,?,?,2,?,?)");
  const prior = (seq, version = "ollama-fixture", status = "ready") =>
    write.run(seq, config.model, version, status, Buffer.alloc(8));
  prior(1);
  prior(2, "ollama-fixture", "failed");
  prior(1, "other");
  const snapshot = () => db.prepare("SELECT seq,version,status,hex(embedding) AS bytes FROM vectors ORDER BY seq,version").all();
  return { home, root, file, db, insert, prior, snapshot };
}

test("Light rebuild replaces only its revision after success and preserves concurrent saves and exports", sqlite, async t => {
  const { file, db, insert, prior, snapshot } = await fixture(t);
  const initial = snapshot();
  const inputs = [];
  t.mock.method(globalThis, "fetch", ollama(text => {
    inputs.push(text);
    if (inputs.length === 2) {
      assert.deepEqual(snapshot(), initial);
      db.exec("UPDATE notes SET exported=1 WHERE seq=2");
      prior(insert({ content: "saved during rebuild" }));
    }
    return [1, 0];
  }));
  assert.match(lightSearchStatus(file), /50% coverage/);
  assert.deepEqual(await rebuildLight(file), { count: 1 });
  assert.deepEqual(inputs, ["new rule", "second"]);
  const rows = snapshot();
  assert.notEqual(rows[0].bytes, initial[0].bytes);
  assert.deepEqual(rows.slice(1, 3), initial.slice(1));
  assert.equal(rows[3].bytes, initial[0].bytes);
  assert.equal(rows[3].seq, 3);
  assert.match(lightSearchStatus(file), /2 of 2 notes indexed · 100% coverage/);
});

test("a failed embed, inconsistent width, changed settings or failed commit preserves the old index", sqlite, async t => {
  const { root, file, db, snapshot } = await fixture(t);
  const before = snapshot();
  const request = t.mock.method(globalThis, "fetch", ollama(text => {
    if (text === "second") throw Error("provider offline");
    return [1, 0];
  }));
  await assert.rejects(rebuildLight(file), /provider offline/);
  assert.deepEqual(snapshot(), before);
  request.mock.mockImplementation(ollama(text => text === "second" ? [1, 0, 0] : [1, 0]));
  await assert.rejects(rebuildLight(file), /dimensions changed/);
  assert.deepEqual(snapshot(), before);
  request.mock.mockImplementation(ollama(() => [1, 0]));
  await assert.rejects(rebuildLight(file, done => {
    if (done === 2) fs.writeFileSync(path.join(root, "light-search.json"), '{"provider":"keywords"}');
  }), /settings changed/);
  assert.deepEqual(snapshot(), before);
  await configureLight(root, config);
  db.exec("CREATE TRIGGER reject BEFORE UPDATE ON vectors WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT,'disk full'); END");
  await assert.rejects(rebuildLight(file), /disk full/);
  assert.deepEqual(snapshot(), before);
});

test("an interrupted rebuild leaves the previous vectors intact and a retry repairs failed rows", sqlite, async t => {
  const { file, snapshot } = await fixture(t);
  const before = snapshot();
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { rebuildLight } from ${JSON.stringify(new URL("../src/light-rebuild.js", import.meta.url).href)};
    globalThis.fetch = (${ollama.toString()})(() => [1, 0]);
    await rebuildLight(process.argv[1], done => { if (done === 1) process.exit(39); });
  `, file], { timeout: 15000, encoding: "utf8" });
  assert.equal(child.status, 39, child.stderr);
  assert.deepEqual(snapshot(), before);
  t.mock.method(globalThis, "fetch", ollama(() => [1, 0]));
  assert.deepEqual(await rebuildLight(file), { count: 2 });
  assert.match(lightSearchStatus(file), /2 of 2 notes indexed · 100% coverage/);
});

test("CLI rebuild requires local storage and never downloads a model or contacts a cloud provider", sqlite, async t => {
  const { home, root, file } = await fixture(t);
  const { main } = await import("../src/cli.js");
  const env = process.env;
  process.env = { ...env, MEMRO_HOME: home };
  delete process.env.MEMRO_API_KEY;
  t.after(() => { process.env = env; });
  const request = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const run = (...args) => main(["embeddings", "rebuild", ...args]);
  await assert.rejects(run(), /Choose Light/);
  fs.writeFileSync(path.join(root, "credentials.json"), '{"mode":"local"}');
  await assert.rejects(run("--staging"), /Choose Light/);
  await assert.rejects(run("extra"), /Usage/);
  for (const provider of ["keywords", "openai", "voyage"]) {
    await configureLight(root, { provider });
    await assert.rejects(run(), /on-device model/);
    if (provider !== "keywords") assert.match(lightSearchStatus(file), /API charges/);
  }
  await configureLight(root, { provider: "local" }, async () => {});
  assert.match(lightSearchStatus(file), /45.5 MB download · on device/);
  await assert.rejects(run(), /model files are missing/);
  assert.equal(request.mock.callCount(), 0);
  await configureLight(root, config);
  request.mock.mockImplementation(ollama(() => [0, 1]));
  await run();
  assert.match(lightSearchStatus(file), /100% coverage/);
});

test("an offline rebuild repairs a corrupt vector and refreshes cached recall in a running coordinator",
  { skip: !process.env.MEMRO_TEST_LIGHT_ASSETS || !sqliteAvailable(), timeout: 30000 }, async t => {
    const { setTimeout: delay } = await import("node:timers/promises");
    const { modelDir, localProfile } = await import("../src/light-model.js");
    const { createLocalMemory } = await import("../src/local.js");
    const { root, file, db } = await fixture(t);
    fs.cpSync(process.env.MEMRO_TEST_LIGHT_ASSETS, modelDir(root), { recursive: true });
    t.mock.method(globalThis, "fetch", () => assert.fail("unexpected download"));
    await configureLight(root, { provider: "local" });
    db.exec("DELETE FROM notes");
    db.prepare("INSERT INTO notes(record) VALUES(?)").run(JSON.stringify({ id: "rule", content: "never deploy on Fridays" }));
    const { model, version, dims } = localProfile;
    db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?)").run(1, model, version, dims, "ready", Buffer.alloc(4 * dims));
    const memory = createLocalMemory({ file });
    const recall = async () => (await memory.search({ query: "when can we release?" }))[1];
    try {
      const until = Date.now() + 20000;
      while (memory.indexed !== 1 && Date.now() < until) {
        await recall();
        await delay(50);
      }
      assert.equal(memory.indexed, 1);
      const stale = await recall();
      assert.equal(stale.search_mode, "hybrid");
      assert.deepEqual(stale.results, []);
      assert.deepEqual(await rebuildLight(file), { count: 1 });
      while (Date.now() < until) {
        if ((await recall()).results[0]?.id === "rule") return;
        await delay(100);
      }
      assert.fail("coordinator kept using the stale index");
    } finally { await memory.close(); }
  });

test("rebuild migrates a legacy-only history and indexes each note once", sqlite, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-rebuild-migration-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  await configureLight(home, config);
  const legacy = path.join(home, "local-memory.json");
  const file = path.join(home, "local-memory.sqlite");
  const raw = '[{"content":"old decision"}]';
  fs.writeFileSync(legacy, raw);
  t.mock.method(globalThis, "fetch", ollama(() => [1, 0]));
  assert.equal((await rebuildLight(file)).count, 1);
  assert.equal((await rebuildLight(file)).count, 1);
  assert.equal(fs.readFileSync(legacy + ".migrated", "utf8"), raw);
});
