// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { localProfile } from "../src/light-model.js";
import { openLightStore, sqliteAvailable } from "../src/light-store.js";

// Exercise the real SQLite index, worker, queue and ranking without downloading
// a model or sending a query to a provider.
async function fixture(t, onFile = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-semantic-"));
  const src = path.join(dir, "src");
  let memory;
  t.after(async () => {
    await memory?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.cpSync(new URL("../src/", import.meta.url), src, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  const worker = path.join(src, "light-worker.js");
  const marker = "const embed = await createEmbedder(config, dir);";
  const code = fs.readFileSync(worker, "utf8");
  assert.ok(code.includes(marker));
  fs.writeFileSync(worker, code.replace(marker, `
    const embed = async query => {
      if (query === "failure") throw Error("private provider error");
      if (query === "stall") await new Promise(resolve => setTimeout(resolve, 1500));
      return Float32Array.of(1, ...Array(383).fill(0));
    };`));
  const file = path.join(dir, "local-memory.json");
  const { model, version, dims } = localProfile;
  const store = openLightStore(file);
  try {
    const seq = store.insert({ id: "pedals", content: "two wheels and pedals", created_at: new Date().toISOString() });
    const vector = new Float32Array(dims);
    vector[0] = 1;
    store.db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?)")
      .run(seq, model, version, dims, "ready", Buffer.from(vector.buffer));
  } finally { store.close(); }
  fs.writeFileSync(path.join(dir, "light-search.json"), JSON.stringify({ provider: "local", model }));
  const { createLocalMemory } = await import(pathToFileURL(path.join(src, "local.js")));
  memory = createLocalMemory({ file });
  onFile(file);
  return memory;
}

test("an external deletion cancels a pending semantic result and its cached predecessor", { skip: !sqliteAvailable() }, async t => {
  let file;
  const memory = await fixture(t, value => { file = value; });
  const query = { query: "bicycle" };
  assert.equal((await memory.search(query))[1].results[0].id, "pedals");
  const pending = memory.search({ query: "stall" });
  const second = openLightStore(file);
  try { second.db.exec("DELETE FROM notes"); } finally { second.close(); }
  assert.deepEqual((await memory.search(query))[1].results, []);
  assert.deepEqual((await pending)[1].results, []);
  assert.deepEqual((await memory.search(query))[1].results, []);
});

test("three bursts of 100 distinct semantic requests keep non-keyword matches", { skip: !sqliteAvailable() }, async t => {
  const memory = await fixture(t);
  assert.deepEqual(memory.search({ query: "bicycle", mode: "keyword" })[1], { results: [] });
  for (let i = 0; i < 3; i++) {
    const responses = await Promise.all(Array.from({ length: 100 }, (_, j) =>
      memory.search({ query: "bicycle " + (100 * i + j) })));
    assert.equal(responses.filter(([, data]) => data.search_mode === "hybrid").length, 100);
    for (const [, data] of responses) assert.equal(data.results[0]?.id, "pedals");
  }
});

test("provider errors, overload and timeout report keyword fallback", { skip: !sqliteAvailable() }, async t => {
  const memory = await fixture(t);
  const [, failed] = await memory.search({ query: "failure", explain: "true" });
  assert.equal(failed.search_mode, "keyword");
  assert.equal(failed.fallback, "provider");
  assert.doesNotMatch(JSON.stringify(failed), /private/);
  const [, small] = await memory.search({ query: "failure", token_budget: "16" });
  assert.equal(small.fallback, "provider");
  assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 64);
  const stalled = memory.search({ query: "stall" });
  const waiting = Array.from({ length: 127 }, (_, i) => memory.search({ query: "cycling " + i }));
  const [, overflow] = await memory.search({ query: "pedals" });
  assert.equal(overflow.fallback, "overload");
  assert.equal(overflow.results[0].id, "pedals");
  assert.equal((await stalled)[1].fallback, "timeout");
  await Promise.all(waiting);
  assert.equal((await memory.search({ query: "bicycle" }))[1].search_mode, "hybrid");
});

test("--why reports a missing index even with no results", { skip: !sqliteAvailable() }, async t => {
  const { coordinatorHome } = await import("../test-support/coordinator.js");
  const { serve } = await import("../src/local.js");
  const { execFile } = await import("../src/child.js");
  const { promisify } = await import("node:util");
  const { fileURLToPath } = await import("node:url");
  let server;
  t.after(() => server?.close());
  const home = coordinatorHome(t, "memro-why-");
  const dir = path.join(home, ".memro");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
  fs.writeFileSync(path.join(dir, "light-search.json"), JSON.stringify({ provider: "local", model: localProfile.model }));
  server = await serve({ port: 0, cloud: null });
  assert.ok(server.port && server.port !== 47817);
  const stdout = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("../bin/memro.js", import.meta.url)), "recall", "--why", "bicycle",
  ], { cwd: home, env: { ...process.env, MEMRO_LOCAL_PORT: String(server.port), MEMRO_KEYCHAIN: "off" }, timeout: 15000 });
  assert.match(stdout, /fell back to keywords \(unavailable\)/);
  assert.match(stdout, /Nothing remembered/);
});
