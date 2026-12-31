// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { installModel, modelDir, modelFilesStatus, downloadBytes, createEmbedder, localProfile, loadLocalModel } from "../src/light-model.js";
import { configureLight, lightSearchStatus } from "../src/light-search.js";
import { openLightStore, sqliteAvailable } from "../src/light-store.js";
import { createLocalMemory } from "../src/local.js";
import { createSearch } from "../src/local-search.js";
import { vectorIndex } from "../src/light-vectors.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-meaning-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("only verified downloads activate a model and keyword selection never downloads", async t => {
  const root = fixture(t);
  await configureLight(root, { provider: "keywords" }, () => assert.fail("download"));
  await assert.rejects(configureLight(root, { provider: "local" },
    dir => installModel(dir, () => new Response("wrong bytes"))), /Invalid local model/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "light-search.json"))).provider, "keywords");
  assert.equal(downloadBytes, 45525303);
  assert.deepEqual(fs.readdirSync(modelDir(root)), []);
});

test("semantic scores never bypass projects, replacements, dates or exact matches", () => {
  const rows = [
    { id: "old", project_id: "x", content: "deploy on Fridays" },
    { id: "new", project_id: "x", content: "never deploy on Fridays", replaces: "old" },
    { id: "other", project_id: "y", content: "release daily" },
    { id: "expired", content: "release Monday", valid_until: "2020-01-01" },
    { id: "exact", content: "release notes" },
    { id: "global", content: "deployment timing" },
  ];
  const semantic = Float32Array.from([1, 0.66, 1, 1, 0, 0.7]);
  const hits = createSearch().rank(rows, "release", { project: "x", semantic });
  assert.deepEqual(hits.map(h => h.id), ["exact", "new", "global"]);
});

test("flat vectors preserve gaps at block boundaries and reject wrong dimensions", async () => {
  const index = vectorIndex(3);
  index.put(256, Float32Array.of(1, 0, 0));
  assert.equal((await index.scores([1, 0, 0]))[256], 1);
  assert.equal((await index.scores([1, 0, 0]))[255], 0);
  await assert.rejects(index.scores([1]), /dimensions/);
  assert.throws(() => index.put(0, [1]), /dimensions/);
});

test("provider selection keeps keys out of settings and rejects changed Ollama models", async t => {
  const root = fixture(t);
  for (const [provider, dims] of [["openai", 1536], ["voyage", 1024]]) {
    await configureLight(root, { provider, api_key: "fixture-secret" });
    assert.doesNotMatch(fs.readFileSync(path.join(root, "light-search.json"), "utf8"), /fixture-secret/);
    const fn = await createEmbedder({ provider }, root, {
      env: { OPENAI_API_KEY: "fixture", VOYAGE_API_KEY: "fixture" },
      fetchImpl: async (url, opts) => {
        assert.equal(opts.headers.Authorization, "Bearer fixture");
        assert.equal(opts.redirect, "error");
        assert.equal(new URL(url).hostname, provider === "voyage" ? "api.voyageai.com" : "api.openai.com");
        return Response.json({ data: [{ embedding: new Array(dims).fill(1) }] });
      },
    });
    assert.equal((await fn("sample")).length, dims);
  }
  const embed = await createEmbedder({ provider: "ollama", model: "nomic-embed-text", digest: "before" }, root, {
    fetchImpl: async url => {
      assert.ok(!url.endsWith("/embed"));
      return Response.json(url.endsWith("/tags") ? { models: [{ name: "nomic-embed-text", digest: "after" }] } : { capabilities: ["embedding"] });
    },
  });
  await assert.rejects(embed("private text"), /changed/);
});

test("real WASM offline recall, restart, immutable corrections and model separation",
  { skip: !process.env.MEMRO_TEST_LIGHT_ASSETS || !sqliteAvailable(), timeout: 30000 }, async t => {
    const root = fixture(t);
    const file = path.join(root, "local-memory.json");
    const offline = async () => assert.fail("unexpected download");
    fs.cpSync(process.env.MEMRO_TEST_LIGHT_ASSETS, modelDir(root), { recursive: true });
    await configureLight(root, { provider: "local" }, dir => installModel(dir, offline));
    const savedFetch = global.fetch;
    global.fetch = offline;
    try {
      const embed = await loadLocalModel(modelDir(root));
      assert.equal((await embed("release")).length, 384);
    } finally { global.fetch = savedFetch; }
    const store = openLightStore(file);
    const seq = store.insert({ id: "rule", project_id: "repo", content: "never deploy on Fridays" });
    store.db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?)").run(seq, localProfile.model, "old", 2, "ready", new Uint8Array(8));
    store.close();
    const query = { query: "when can we release?", project_id: "repo" };
    for (const round of [0, 1]) {
      const memory = createLocalMemory({ file });
      try {
        if (round) {
          assert.equal(memory.workerRunning, false);
          await memory.search(query);
        } else memory.remember({ content: "ledger tables use PostgreSQL", project_id: "repo" });
        const until = Date.now() + 15000;
        while (memory.indexed < 2 && Date.now() < until) await delay(20);
        assert.equal(memory.indexed, 2);
        assert.deepEqual(memory.search({ ...query, mode: "keyword" })[1].results, []);
        assert.equal((await memory.search(query))[1].results[0]?.id, "rule");
        assert.deepEqual((await memory.search({ ...query, project_id: "other" }))[1].results, []);
      } finally { await memory.close(); }
    }
    const db = openLightStore(file);
    try {
      assert.deepEqual(db.db.prepare("SELECT dims FROM vectors WHERE seq=? ORDER BY dims").all(seq).map(v => v.dims), [2, 384]);
    } finally { db.close(); }
  });

test("sharded scan equals scalar scan across sparse blocks and the last partial block", async t => {
  const parallel = vectorIndex(5, 4), scalar = vectorIndex(5, 1);
  t.after(() => parallel.close());
  for (const index of [0, 511, 512, 24192, 50001, 75003, 100002]) {
    const vector = Float32Array.of(.2, .1, 0, index / 100003, -.25);
    parallel.put(index, vector);
    scalar.put(index, vector);
  }
  for (const q of [[1, 0, 0, 0, 0], [0, 0, 0, 1, 1]]) {
    assert.deepEqual(await parallel.scores(q), await scalar.scores(q));
  }
});

test("a running keyword coordinator reindexes old and newly saved notes after opt-in",
  { skip: !process.env.MEMRO_TEST_LIGHT_ASSETS || !sqliteAvailable(), timeout: 30000 }, async t => {
    const root = fixture(t);
    const file = path.join(root, "local-memory.json");
    await configureLight(root, { provider: "keywords" });
    const memory = createLocalMemory({ file });
    try {
      memory.remember({ content: "never deploy on Fridays" });
      fs.cpSync(process.env.MEMRO_TEST_LIGHT_ASSETS, modelDir(root), { recursive: true });
      await configureLight(root, { provider: "local" }, dir => installModel(dir, () => assert.fail("network")));
      memory.remember({ content: "ledger tables use PostgreSQL" });
      const until = Date.now() + 20000;
      while (memory.indexed < 2 && Date.now() < until) await delay(50);
      assert.equal(memory.indexed, 2);
      const query = { query: "when can we release?" };
      const rule = (await memory.search(query))[1].results[0];
      assert.equal(rule?.content, "never deploy on Fridays");
      const hit = await memory.search(query);
      assert.equal(hit[1].results[0].id, rule.id);
      hit[1].results[0].content = "mutated by caller";
      assert.equal((await memory.search(query))[1].results[0].content, rule.content);
      const [, added] = memory.remember({ content: "Replaces " + rule.id + ": never deploy on Fridays or Saturdays" });
      while (memory.indexed < 3 && Date.now() < until) await delay(50);
      assert.equal(memory.indexed, 3);
      const revised = (await memory.search(query))[1].results;
      assert.ok(revised.every(m => m.id !== rule.id));
      assert.ok(revised.some(m => m.id === added.id));
      await configureLight(root, { provider: "keywords" });
      while (memory.indexed && Date.now() < until) await delay(50);
      assert.deepEqual(memory.search({ query: "when can we release?" })[1].results, []);
    } finally { await memory.close(); }
  });

test("a marginal cosine cannot swamp a stronger partial keyword match", () => {
  const notes = [
    { id: "strong", content: "ledger ledger ledger" },
    { id: "weak", content: "ledger with more details" },
    { id: "distant", content: "other material" },
  ];
  const top = cosine => createSearch().rank(notes, "ledger ship", { semantic: [0, cosine, 0] })[0].id;
  assert.equal(top(0), "strong");
  assert.equal(top(0.471), "strong");
  assert.equal(top(0.95), "weak");
});

test("the model sleeps between requests and wakes on save or semantic search",
  { skip: !process.env.MEMRO_TEST_LIGHT_ASSETS || !sqliteAvailable(), timeout: 30000 }, async t => {
    const root = fixture(t);
    const file = path.join(root, "local-memory.json");
    fs.cpSync(process.env.MEMRO_TEST_LIGHT_ASSETS, modelDir(root), { recursive: true });
    await configureLight(root, { provider: "local" }, async () => {});
    const memory = createLocalMemory({ file, idleMs: 200 });
    async function waitFor(condition) {
      const deadline = Date.now() + 8000;
      while (!condition() && Date.now() < deadline) await delay(10);
      assert.ok(condition());
    }
    try {
      assert.equal(memory.workerRunning, false);
      memory.remember({ content: "never deploy on Fridays" });
      await waitFor(() => memory.indexed === 1);
      await waitFor(() => !memory.workerRunning);
      memory.search({ query: "deploy", mode: "keyword" });
      assert.equal(memory.workerRunning, false);
      const query = { query: "when can we release?" };
      // A cold model may exceed the one-second deadline on a busy host.
      // The triggering query wakes it even if that call uses keywords.
      const first = memory.search(query);
      assert.equal(memory.workerRunning, true);
      await first;
      await waitFor(() => memory.indexed === 1);
      const [, result] = await memory.search(query);
      assert.equal(result.search_mode, "hybrid");
      assert.equal(result.results[0].content, "never deploy on Fridays");
      await waitFor(() => !memory.workerRunning);
      memory.remember({ content: "ledger tables use PostgreSQL" });
      await waitFor(() => memory.indexed === 2);
    } finally { await memory.close(); }
  });

test("model status checks every pinned file including same-size corruption without executing it", t => {
  const dir = fixture(t);
  const data = Buffer.from("throw Error('never import model code');".repeat(2000));
  const digest = createHash("sha256").update(data).digest("hex");
  const assets = ["runtime.mjs", "model.onnx"].map(name => ["", name, data.length, digest]);
  const status = () => modelFilesStatus(dir, assets);
  fs.writeFileSync(path.join(dir, "runtime.mjs"), data);
  assert.equal(status(), "missing");
  const file = path.join(dir, "model.onnx");
  fs.writeFileSync(file, data);
  assert.equal(status(), "verified");
  data[data.length - 1] ^= 1;
  fs.writeFileSync(file, data);
  assert.equal(status(), "invalid");
  fs.truncateSync(file, 1);
  assert.equal(status(), "invalid");
  assert.equal(fs.statSync(file).size, 1);
});

test("complete index coverage does not hide a missing or damaged local model", { skip: !sqliteAvailable() }, async t => {
  const root = fixture(t), file = path.join(root, "local-memory.json");
  t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  await configureLight(root, { provider: "local" }, async () => {});
  const store = openLightStore(file);
  try {
    const seq = store.insert({ content: "private note" });
    const { model, version, dims } = localProfile;
    store.db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?)").run(seq, model, version, dims, "ready", Buffer.alloc(dims * 4));
  } finally { store.close(); }
  const text = lightSearchStatus(file);
  assert.match(text, /100% coverage/);
  assert.match(text, /model files missing.*keywords/);
  assert.ok(text.includes("npx memro-cli embeddings use local --model " + localProfile.model));
  assert.doesNotMatch(text, /private note/);
  assert.equal(fs.existsSync(modelDir(root)), false);
  fs.mkdirSync(modelDir(root), { recursive: true });
  fs.writeFileSync(path.join(modelDir(root), "ort.wasm.min.mjs"), "bad");
  assert.match(lightSearchStatus(file), /model files invalid/);
});

test("Light status counts only intact vectors for the selected model revision", { skip: !sqliteAvailable() }, async t => {
  const root = fixture(t), file = path.join(root, "local-memory.json");
  await configureLight(root, { provider: "local" }, async () => {});
  fs.writeFileSync(file, "[]");
  assert.match(lightSearchStatus(file), /No local index yet/);
  assert.deepEqual(fs.readdirSync(root).sort(), ["light-search.json", "local-memory.json"]);
  const store = openLightStore(file);
  try {
    const insert = store.db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?)");
    const { model, version, dims } = localProfile;
    for (const [revision, size, status] of [[version, dims, "ready"], ["old", dims, "ready"],
      [version, 4, "ready"], [version, dims, "failed"], [version, dims, "ready"]]) {
      const seq = store.insert({ content: "private note" });
      insert.run(seq, model, revision, size, status, Buffer.alloc(size * 4));
    }
    store.db.exec("UPDATE notes SET exported=1 WHERE seq=5");
    const text = lightSearchStatus(file);
    assert.match(text, /1 of 4 notes indexed · 1 failed/);
    assert.doesNotMatch(text, /private note/);
  } finally { store.close(); }
});

test("keyword switch and status never probe a provider, start a daemon or touch notes", async t => {
  const { main } = await import("../src/cli.js");
  const home = fixture(t), root = path.join(home, ".memro");
  const previous = process.env;
  process.env = { ...previous, MEMRO_HOME: home };
  delete process.env.MEMRO_API_KEY;
  t.after(() => { process.env = previous; });
  t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const args = ["embeddings", "use", "keywords"];
  await assert.rejects(main(args), /Choose Light/);
  await configureLight(root, { provider: "openai" });
  fs.writeFileSync(path.join(root, "credentials.json"), JSON.stringify({ mode: "local" }));
  const file = path.join(root, "local-memory.json");
  fs.writeFileSync(file, "[]");
  await assert.rejects(main([...args, "--model", "bad"]), /Usage/);
  await assert.rejects(main([...args, "--staging"]), /Choose Light/);
  const lines = [];
  const output = t.mock.method(process.stdout, "write", text => { lines.push(text); return true; });
  try { await main(["embeddings", "status"]); } finally { output.mock.restore(); }
  assert.equal(lines.length, 2);
  assert.match(lines[0], /Configured Light search/);
  assert.match(lines[1], /No local index yet|Index unavailable/);
  await main(args);
  assert.match(lightSearchStatus(file), /keywords only/);
  assert.equal(fs.readFileSync(file, "utf8"), "[]");
  assert.equal(fs.existsSync(path.join(root, "local.json")), false);
  fs.writeFileSync(path.join(root, "light-search.json"), "{private");
  assert.match(lightSearchStatus(file), /Cannot read/);
  assert.doesNotMatch(lightSearchStatus(file), /private/);
});
