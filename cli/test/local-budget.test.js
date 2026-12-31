// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startBlood } from "../test-support/blood.js";
import { createLocalMemory } from "../src/local.js";

import { fitRecallBudget } from "../src/recall-budget.js";

for (const engine of ["Node", "Blood"]) test(engine + " fits whole ranked results in a UTF-8 budget", {
  skip: engine === "Blood" && !process.env.MEMRO_BLOOD_TEST_BINARY,
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-budget-"));
  const dir = path.join(home, ".memro");
  const file = path.join(dir, "local-memory.json");
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8 });
  });
  fs.mkdirSync(dir);
  const seed = createLocalMemory({ file });
  for (const [content, saved_by] of [
    ['orbit "東京"  \r\napproved', "A"], ['orbit "東京"\napproved', "A"],
    ['orbit "東京"\napproved', "B"], ['orbit "東京"\nnot approved', "A"],
    ["orbit " + "x".repeat(3000), "C"],
  ]) assert.equal(seed.remember({ content, saved_by })[0], 200);
  await seed.close();
  let search;
  if (engine === "Blood") {
    const { port, token } = await startBlood(home, false, stops);
    assert.ok(port > 0 && port !== 47817);
    search = async args => {
      const res = await fetch("http://127.0.0.1:" + port + "/search?" + new URLSearchParams(args),
        { headers: {Authorization: "Bearer " + token}, signal: AbortSignal.timeout(5000) });
      return [res.status, await res.json()];
    };
  } else {
    const mem = createLocalMemory({ file });
    stops.push(() => mem.close());
    search = args => mem.search(args);
  }
  const args = { query: "orbit", mode: "keyword" };
  const [, { results }] = await search(args);
  assert.equal(results.length, 5);
  for (const tokens of [16, 64, 110, 180, 256, 2000]) {
    const [status, packed] = await search({ ...args, token_budget: String(tokens) });
    assert.equal(status, 200);
    const expected = fitRecallBudget(results, tokens);
    assert.deepEqual(packed, expected);
    assert.ok(Buffer.byteLength(JSON.stringify(packed)) <= tokens * 4);
    if (tokens === 16) assert.deepEqual(packed, {results: [], budget_exceeded: true});
    if (tokens === 2000) assert.equal(packed.results.length, 4);
  }
  for (const bad of ["", "15", "1.5", "-1", "1000001", "x"]) {
    assert.equal((await search({ ...args, token_budget: bad }))[0], 400, bad);
  }
});
