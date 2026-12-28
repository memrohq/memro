// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Run from cli/ with node --expose-gc bench/local-search.mjs [path/to/baseline.mjs].
// Use a fresh process per size via MEMRO_BENCH_SIZE=100000 for isolated heap measurements.
// The baseline check compares the entire ordering and similarity of each hit.
import { createSearch } from "../src/local-search.js";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const baseline = process.argv[2] && await import(pathToFileURL(process.argv[2]));
if (baseline) compareRandomized();
const sizes = process.env.MEMRO_BENCH_SIZE ? [Number(process.env.MEMRO_BENCH_SIZE)] : [1000, 10000, 50000, 100000];
const retained = () => {
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
};
for (const n of sizes) {
  const items = Array.from({ length: n }, (_, id) => ({
    id: String(id), content: `Project ledger file invoice${id} release number ${id} deployment shard${id % 100}`,
    created_at: new Date(1700000000000 + id * 1000).toISOString(),
  }));
  global.gc?.();
  const memory = retained();
  const startBuild = performance.now();
  const current = createSearch({ immutable: true }), old = baseline?.createSearch();
  await current.warm(items);
  const build = performance.now() - startBuild;
  const first = performance.now();
  current.rank(items, "invoice123", { limit: 10 });
  const firstQuery = performance.now() - first;
  global.gc?.();
  console.log(n, "build", build.toFixed(1), "ms", "first search", firstQuery.toFixed(2), "ms",
    global.gc ? "heap + buffers delta " + ((retained() - memory) / 1048576).toFixed(1) + " MiB" : "memory requires --expose-gc");
  await old?.warm(items);
  // Exercise an import whose timestamps are out of insertion order as well
  // as the append-only case where a full sort can exploit sorted runs.
  const imported = items.map((item, i) => ({ ...item, created_at: items[i * 7919 % n].created_at }));
  for (const [query, corpus] of [["invoice123 deployment", items], ["invoice123", items],
    ["deplyoment", items], ["deployment shard12", imported]]) {
    if (old) {
      const reference = old.rank(corpus, query);
      assert.deepEqual(current.rank(corpus, query), reference);
      assert.deepEqual(current.rank(corpus, query, { limit: 10 }), reference.slice(0, 10));
    }
    for (const [name, ranker] of [["baseline", old], ["current", current]]) {
      if (!ranker) continue;
      const times = [];
      const samples = name === "current" ? 100 : 20;
      for (let i = -10; i < samples; i++) {
        const start = performance.now();
        const hits = ranker.rank(corpus, query, { limit: 10 }).slice(0, 10);
        const ms = performance.now() - start;
        assert.ok(hits.length);
        if (i >= 0) times.push(ms);
      }
      times.sort((a, b) => a - b);
      console.log(n, query, name, "p50", times[samples / 2 - 1].toFixed(2), "p95", times[samples * 0.95 - 1].toFixed(2), "ms");
    }
  }
}

// Replay the same visibility, tie, typo and limit cases on both implementations.
function compareRandomized() {
  let seed = 561;
  const pick = list => list[(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % list.length];
  const words = ["routez", "router", "routes", "routed", "deploy", "deployment", "invoice", "invoices",
    "cartTotal", "cart_total", "reroute", "青空", "résumé", "release", "refund", "refunding"];
  const queries = [...words, "routeq", "oruter", "deplyoment", "nvoice", "deplo", "inovice", "releasex", "refunds"];
  for (let round = 0; round < 30; round++) {
    const old = baseline.createSearch(), current = createSearch({ immutable: true });
    const items = Array.from({ length: 120 }, (_, i) => ({
      id: String(i), content: [pick(words), pick(words), pick(words)].join(" "),
      project_id: pick(["", "shop", "bank"]), created_at: pick(["2025-01-01", "2025-01-02", "2025-01-03"]),
      ...(i % 11 === 0 ? { valid_until: "2026-01-01" } : {}),
      ...(i % 17 === 0 ? { inactive_reason: "old" } : {}),
      ...(i > 1 && i % 7 === 0 ? { replaces: String(i - 1) } : {}),
    }));
    for (let i = 0; i < 40; i++) {
      const q = pick(queries) + (i % 2 ? " " + pick(queries) : "");
      const options = { project: pick(["", "shop", "bank"]), now: pick([0, Date.UTC(2026, 2)]),
        limit: pick([1, 3, 10, 50, Infinity]) };
      assert.deepEqual(current.rank(items, q, options), old.rank(items, q, options), JSON.stringify({ round, q, options }));
    }
  }
  console.log("1200 randomized comparisons passed");
}
