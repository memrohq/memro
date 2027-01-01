// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { createSearch } from "../src/local-search.js";
import { evaluateCoding, percentile } from "../bench/quality/recall.mjs";

test("literal repository paths outrank newer backups, word matches and reordered paths", () => {
  assert.deepEqual(evaluateCoding(), { questions: 16, top1: 16, top3: 16, forbidden: 0 });
});

test("literal matches respect visibility and stable ties without increasing hook similarity", () => {
  const items = ["tmp/src/view.ts.bak", "test-src/view.ts", "src/view.tsx", "src/view.ts",
    "Change C:\\shop\\src\\view.ts. Keep the old location.", "src/view.ts", "src/view.ts"]
    .map((content, id) => ({ content, id: String(id), project_id: "shop" }));
  items[3].project_id = "other";
  items[5].valid_until = "2000-01-01";
  items[6].is_superseded = true;
  const index = createSearch({ immutable: true });
  for (const semantic of [undefined, items.map(() => .8)]) {
    const all = index.rank(items, "src/view.ts", { project: "shop", semantic, distinct: true });
    assert.equal(all[0].id, "4");
    assert.ok(all.every(r => !["3", "5", "6"].includes(r.id)));
    const single = index.rank(items, "src\\view.ts", { project: "shop", limit: 1, semantic });
    assert.deepEqual(single, all.slice(0, 1));
    assert.equal(index.rank(items, "src/view.ts missingword", { project: "shop", semantic })[0].similarity, .75);
  }
});

test("shortlists survive dense, sparse, empty and semantic searches without leaking earlier scores", () => {
  const search = createSearch({ immutable: true });
  const items = Array.from({ length: 1500 }, (_, i) => ({
    content: "build module" + i + " " + (i % 30 === 0 ? "pineapple" : "apple"),
    id: String(i), project_id: i % 9 === 0 ? "" : "shop",
  }));
  const semantic = items.map((_, i) => i === 1001 ? .88 : 0);
  for (const [query, scores] of [["pineapple"], ["build"], ["module321"], ["nothing"], ["module44", semantic],
    ["module44"], ["pineapple module800"], ["pineapplle"], ["build"], ["nothing"], ["module1001"]]) {
    const options = { project: "shop", distinct: true, explain: true, semantic: scores };
    const all = createSearch().rank(items, query, options);
    for (const limit of [1, 3, 7, 100]) {
      assert.deepEqual(search.rank(items, query, { ...options, limit }), all.slice(0, limit), query);
    }
  }
});

test("percentiles use nearest rank and leave unmeasured samples empty", () => {
  assert.equal(percentile([], .95), null);
  assert.equal(percentile([3, 1, 2], .95), 3);
  assert.equal(percentile(Array.from({ length: 20 }, (_, n) => 20 - n), .95), 19);
});

test("a partial path match cannot outrank full coverage in keyword or hybrid search", () => {
  const items = [{ id: "partial", content: "src/cart.ts" }, { id: "all", content: "rounding cart.ts in src" }];
  for (const semantic of [undefined, [.99, .5]]) {
    const search = createSearch({ immutable: true });
    for (const limit of [1, 2]) {
      const result = search.rank(items, "src/cart.ts rounding", { semantic, limit });
      assert.equal(result[0].id, "all");
      assert.equal(result[0].similarity, 1);
    }
  }
});
