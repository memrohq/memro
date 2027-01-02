// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { pathToFileURL } from "node:url";
import { createSearch } from "../../src/local-search.js";
import { fitRecallBudget } from "../../src/recall-budget.js";

// Synthetic sources, never fetched from a checkout or a user's profile.
// Labels stay outside the ranker. Line numbers are one-based, inclusive.
import { packContext } from "./pack-evidence.mjs";
import { codingStories } from "./evidence-cases.mjs";

export const now = Date.parse("2027-01-01T12:00:00Z");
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
  const offset = ref.start - (row.excerpt ? row.start_line : 1);
  return Number.isSafeInteger(offset) && offset >= 0 &&
    lines.slice(offset, offset + ref.text.split("\n").length).join("\n") === ref.text;
}

export function traceEvidence(gold, ranked, packed) {
  if (!gold.length) throw new Error("A scored evidence case needs a reference");
  const stage = rows => {
    const found = gold.map(ref => rows.some(row => contains(row, ref)));
    return { ids: rows.map(row => row.id), hits: found.filter(Boolean).length,
      complete: found.every(Boolean), outsideProject: rows.filter(row => row.project_id !== gold[0].project_id).length };
  };
  const retrieved = stage(ranked), context = stage(packed);
  if (gold.some(ref => packed.some(row => contains(row, ref)) && !ranked.some(row => contains(row, ref)))) {
    throw new Error("Packed evidence absent from retrieval");
  }
  const rank = (rows, ref) => rows.findIndex(row => contains(row, ref)) + 1 || null;
  const spans = gold.map(ref => ({
    id: ref.id, start: ref.start, end: ref.start + ref.text.split("\n").length - 1,
    retrievedRank: rank(ranked, ref), contextRank: rank(packed, ref),
  }));
  return { spans, coverage: retrieved.hits ? context.hits / retrieved.hits : null,
    retention: context.hits / gold.length, at3: stage(ranked.slice(0, 3)), at5: stage(ranked.slice(0, 5)), retrieved, context,
    missingAt: !retrieved.complete ? "retrieval" : !context.complete ? "packing" : null };
}

export const suite = [...cases.map(c => ({ ...c, items, project: scope.project_id })), ...codingStories()];

export function search({ items, query, project }) {
  return createSearch({ immutable: true }).rank(items, query, { project, limit: 15, now });
}

// Accept a graded reply only when there was an actual reader. Output
// correctness and whether its citations support it are separate metrics.
export function evaluateAnswer(trace, answer) {
  if (!answer) return null;
  if (typeof answer.correct !== "boolean" || !Array.isArray(answer.references)) throw Error("Ungraded answer");
  const cited = trace.spans.filter(span => span.contextRank && answer.references.some(ref =>
    ref.id === span.id && ref.start === span.start && ref.end === span.end));
  return { correct: answer.correct, cited: cited.length,
    failureWithCompleteEvidence: trace.context.complete && !answer.correct };
}

// Optional, synchronous replay adapter gets only the question and the
// final serialized page. Never expose labels, ranks or unselected sources.
export function evaluateEvidence(budget = 180, mode = "baseline", inputs = suite, answer) {
  if (!["baseline", "rank", "preview"].includes(mode)) throw Error("Unknown packing mode");
  return inputs.map(task => {
    const { name, query, gold, items } = task;
    if (!gold.every(ref => items.some(row => contains(row, ref)))) throw new Error("Bad reference in " + name);
    const ranked = search(task);
    const page = mode === "baseline" ? fitRecallBudget(ranked, budget) :
      packContext(query, ranked, budget, now, { previews: mode === "preview" });
    const size = Buffer.byteLength(JSON.stringify(page));
    if (size > budget * 4) throw Error("Over budget in " + name);
    const report = traceEvidence(gold, ranked, page.results);
    return { name, budget, mode, size, ...report, answer: evaluateAnswer(report, answer?.(query, JSON.stringify(page))) };
  });
}

export function summarize(rows) {
  const count = fn => rows.reduce((total, row) => total + Number(fn(row)), 0);
  const available = count(r => r.spans.length), retrieved = count(r => r.retrieved.hits);
  const retained = count(r => r.context.hits);
  return { questions: rows.length, available, retrieved, retained,
    coverage: retrieved ? retained / retrieved : null, retention: retained / available,
    all3: count(r => r.at3.complete), all5: count(r => r.at5.complete),
    complete: count(r => r.context.complete), bytes: count(r => r.size),
    graded: count(r => r.answer !== null),
    correct: rows.some(r => r.answer) ? count(r => r.answer?.correct ?? false) : null,
    wrongWithCompleteEvidence: rows.some(r => r.answer) ?
      count(r => r.answer?.failureWithCompleteEvidence ?? false) : null };
}

// Optional in-process packing timing. Use the same rows for both arms,
// excluding search, evaluation, process startup and model generation.
function measurePacking() {
  const pool = suite.map(task => ({ query: task.query, rows: search(task) }));
  const samples = { baseline: [], preview: [] };
  for (let round = 0; round < 6; round++) {
    for (const { query, rows } of pool) {
      for (const mode of round % 2 ? ["preview", "baseline"] : ["baseline", "preview"]) {
        const start = performance.now();
        if (mode === "baseline") fitRecallBudget(rows, 180);
        else packContext(query, rows, 180, now);
        if (round) samples[mode].push(performance.now() - start);
      }
    }
  }
  for (const [mode, values] of Object.entries(samples)) {
    values.sort((a, b) => a - b);
    const percentile = p => +values[Math.ceil(p * values.length) - 1].toFixed(4);
    console.log(JSON.stringify({ mode, samples: values.length, p50ms: percentile(.5), p95ms: percentile(.95) }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--timing")) measurePacking();
  for (const budget of [180, 512]) {
    const control = evaluateEvidence(budget);
    for (const mode of ["baseline", "rank", "preview"]) {
      const rows = mode === "baseline" ? control : evaluateEvidence(budget, mode);
      const changed = win => rows.filter((r, i) => r.context.complete === win && control[i].context.complete !== win)
        .map(r => r.name);
      console.log(JSON.stringify({ budget, mode, ...summarize(rows), wins: changed(true), losses: changed(false),
        ...(process.argv.includes("--trace") && { rows }) }));
    }
  }
}
