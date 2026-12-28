// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Run from cli/ with node bench/local-search.mjs [path/to/baseline.mjs].
// The baseline check compares the entire ordering and similarity of each hit.
import { createSearch } from "../src/local-search.js";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const baseline = process.argv[2] && await import(pathToFileURL(process.argv[2]));
for (const n of [1000, 10000, 50000]) {
  const items = Array.from({ length: n }, (_, id) => ({
    id: String(id), content: `Project ledger file invoice${id} release number ${id} deployment shard${id % 100}`,
    created_at: new Date(1700000000000 + id * 1000).toISOString(),
  }));
  const current = createSearch(), old = baseline?.createSearch();
  await current.warm(items);
  await old?.warm(items);
  for (const query of ["invoice123 deployment", "invoice123", "deplyoment"]) {
    if (old) assert.deepEqual(current.rank(items, query), old.rank(items, query));
    for (const [name, ranker] of [["baseline", old], ["current", current]]) {
      if (!ranker) continue;
      const times = [];
      for (let i = -3; i < 20; i++) {
        const start = performance.now();
        const hits = ranker.rank(items, query, { limit: 10 }).slice(0, 10);
        const ms = performance.now() - start;
        assert.ok(hits.length);
        if (i >= 0) times.push(ms);
      }
      times.sort((a, b) => a - b);
      console.log(n, query, name, "p50", times[9].toFixed(2), "p95", times[18].toFixed(2), "ms");
    }
  }
}
