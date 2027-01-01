// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createSearch } from "../../src/local-search.js";
import { pathToFileURL } from "node:url";

// Development cases, not a held-out evaluation. Same vocabulary and newer
// decoys make incidental word overlap an unreliable guide to file identity.
export function codingCases() {
  const items = [], queries = [];
  function note(content, project_id = "shop", extra = {}) {
    const id = String(items.length);
    items.push({ id, content, project_id, created_at: new Date(1700000000000 + items.length).toISOString(), ...extra });
    return id;
  }
  for (const [file, decision] of [
    ["checkout/tax.ts", "Round only after discounts, with half-even rounding for tax."],
    ["orders/sync.go", "Use the job id to reject duplicate sends after a retry."],
    ["cache/io.py", "Write a temporary file and rename it before acknowledging a save."],
    ["web/routes.ts", "Keep private dashboards behind the account guard."],
    ["admin/role.js", "Request a second review before updating the owner role."],
    ["billing/quota.rs", "Check the balance under the transaction lock before reserving."],
    ["sync/read.sql", "Read at the same snapshot as the cursor to avoid missing records."],
    ["ci/setup.sh", "Run the integration suite after restoring fixtures in a fresh workspace."],
  ]) {
    const ref = "src/" + file;
    const obsolete = note(ref + " obsolete approach");
    const answer = note("Decision for " + ref + " — " + decision, "shop", { replaces: obsolete });
    note(ref, "other");
    note("test-" + ref);
    note(ref + ".bak");
    note(ref.replaceAll("/", " "));
    note(ref.split("/").reverse().join("/"));
    queries.push({ query: ref, answer, obsolete });
    queries.push({ query: "What did we decide about " + ref.replaceAll("/", "\\") + "?", answer, obsolete });
  }
  return { items, queries };
}

export function evaluateCoding() {
  const { items, queries } = codingCases();
  const index = createSearch({ immutable: true });
  let top1 = 0, top3 = 0, forbidden = 0;
  for (const { query, answer, obsolete } of queries) {
    const rows = index.rank(items, query, { project: "shop", limit: 3 });
    top1 += Number(rows[0]?.id === answer);
    top3 += Number(rows.some(r => r.id === answer));
    forbidden += rows.filter(r => r.id === obsolete || r.project_id !== "shop").length;
  }
  return { questions: queries.length, top1, top3, forbidden };
}

export function percentile(ms, fraction) {
  if (!ms.length) return null;
  return +[...ms].sort((a, b) => a - b)[Math.ceil(ms.length * fraction) - 1].toFixed(3);
}

// Rank different queries so a repeated-result cache cannot hide the cost.
export function measureRecall(size = 25000, samples = 300) {
  const index = createSearch({ immutable: true });
  const items = Array.from({ length: size }, (_, i) => ({
    id: String(i), content: "Build pipeline module" + i + " requires worker" + (i % 200),
    project_id: "shop", created_at: "2026-12-01T00:00:00.000Z",
  }));
  const rank = query => index.rank(items, query, { project: "shop", limit: 3 });
  const start = performance.now();
  rank("module0");
  const coldMs = +(performance.now() - start).toFixed(2);
  const timings = {};
  for (const type of ["sparse", "common"]) {
    const ms = [];
    for (let i = -25; i < samples; i++) {
      const offset = Math.abs(i * 7919) % size;
      const query = type === "sparse" ? "module" + offset : "pipeline worker" + (offset % 200);
      const t = performance.now();
      const first = rank(query)[0];
      if (i >= 0) ms.push(performance.now() - t);
      if (!first || (type === "sparse" && first.id !== String(offset)) ||
          (type === "common" && Number(first.id) % 200 !== offset % 200)) throw Error("Wrong ranked result");
    }
    timings[type] = { samples, p50Ms: percentile(ms, .5), p95Ms: percentile(ms, .95), p99Ms: percentile(ms, .99) };
  }
  return { size, coldMs, ...timings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({ coding: evaluateCoding(), keyword: measureRecall() }, null, 2));
}
