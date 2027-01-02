// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { pathToFileURL } from "node:url";
import { createSearch } from "../../src/local-search.js";
import { fitRecallBudget } from "../../src/recall-budget.js";

// Synthetic sources, never fetched from a checkout or a user's profile.
// Labels stay outside the ranker. Line numbers are one-based, inclusive.
const now = Date.parse("2027-01-01T12:00:00Z");
const scope = { project_id: "shop", repo: "shop/web", revision: "rev2" };
const source = (id, content, extra) => ({
  ...scope, id, content, created_at: "2026-12-01T00:00:00Z", ...extra,
});
const caller = "src/checkout.ts imports charge from src/billing.ts";
const check = "tests/checkout.test.ts exercises charge through src/checkout.ts";
const decision = "ADR-42 requires an idempotency key before retrying a charge.";
const longNote = "Release checklist\n" + "Review the release notes.\n".repeat(32);
const items = [
  source("import", "Checkout dependencies\n" + caller),
  source("test", check),
  source("policy", "src/billing.ts retry policy\n" + decision, { replaces: "old" }),
  source("old", "src/billing.ts retry policy allows unconditional retries"),
  source("other", caller + "\n" + decision, { project_id: "other" }),
  source("notes", longNote + "Run reconciliation before the payout cutover."),
  source("decoy", "Payout cutover meeting notes"),
  source("billing", "admin/billing.ts imports preview from src/mock.ts"),
  source("handoff", "Claude held src/billing.ts during yesterday's release."),
];
const span = (id, start, text) => ({ ...scope, id, start, text });
const dependency = span("import", 2, caller);
const test = span("test", 1, check);
export const cases = [
  { name: "caller", query: "What imports src/billing.ts?", gold: [dependency] },
  { name: "impact", query: "Changing src/billing.ts, which checkout test should run?",
    gold: [dependency, test] },
  { name: "decision", query: "Why does src/billing.ts have a retry policy?",
    gold: [span("policy", 2, decision)] },
  { name: "packing", query: "What must run before the payout cutover?",
    gold: [span("notes", 34, "Run reconciliation before the payout cutover.")] },
  { name: "indirect", query: "How can duplicate withdrawals be prevented?",
    gold: [span("policy", 2, decision)] },
];

// A retrieved note alone is not evidence that the model saw the right passage.
// Require the same source snapshot and the exact lines, even for a duplicate name.
function contains(row, ref) {
  if (!["project_id", "repo", "revision", "id"].every(k => row[k] === ref[k])) return false;
  const lines = row.content.split(/\r?\n/);
  return lines.slice(ref.start - 1, ref.start - 1 + ref.text.split("\n").length).join("\n") === ref.text;
}

export function traceEvidence(gold, ranked, packed) {
  if (!gold.length) throw new Error("A scored evidence case needs a reference");
  const stage = rows => {
    const found = gold.map(ref => rows.some(row => contains(row, ref)));
    return { ids: rows.map(row => row.id), hits: found.filter(Boolean).length,
      complete: found.every(Boolean), outsideProject: rows.filter(row => row.project_id !== gold[0].project_id).length };
  };
  const retrieved = stage(ranked), context = stage(packed);
  const rank = (rows, ref) => rows.findIndex(row => contains(row, ref)) + 1 || null;
  const spans = gold.map(ref => ({
    id: ref.id, start: ref.start, end: ref.start + ref.text.split("\n").length - 1,
    retrievedRank: rank(ranked, ref), contextRank: rank(packed, ref),
  }));
  return { spans, at3: stage(ranked.slice(0, 3)), at5: stage(ranked.slice(0, 5)), retrieved, context,
    missingAt: !retrieved.complete ? "retrieval" : !context.complete ? "packing" : null };
}

export function evaluateEvidence(budget = 180) {
  const index = createSearch({ immutable: true });
  return cases.map(({ name, query, gold }) => {
    if (!gold.every(ref => items.some(row => contains(row, ref)))) throw new Error("Bad reference in " + name);
    const ranked = index.rank(items, query, { project: scope.project_id, limit: 15, now });
    const packed = fitRecallBudget(ranked, budget);
    return { name, budget, ...traceEvidence(gold, ranked, packed.results) };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify([180, 512].flatMap(evaluateEvidence), null, 2));
}
