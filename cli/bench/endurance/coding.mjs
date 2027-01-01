// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createSearch } from "../../src/local-search.js";

// Consume the real connector's TestGitHubDumpChunks output. Do not index
// the evaluation's reference answers or print the corpus or question IDs.
export function evaluate(rows, questions) {
  if (!rows.length || !Array.isArray(questions) || !questions.length) throw Error("Missing evaluation data");
  const repo = rows[0]?.metadata?.repo;
  if (typeof repo !== "string" || !repo.trim()) throw Error("Expected a single repository");
  const available = new Set();
  const notes = rows.map(({ metadata, event_date, content }, i) => {
    if (metadata?.repo !== repo || !Number.isSafeInteger(metadata?.number) || metadata.number <= 0 ||
        typeof content !== "string" || !content.trim() || !Number.isFinite(Date.parse(event_date))) {
      throw Error("Expected nonempty, dated GitHub chunks from a single repository");
    }
    available.add(metadata.number);
    return { id: String(i), content, created_at: event_date, project_id: "eval", number: metadata.number };
  });
  const index = createSearch({ immutable: true });
  const result = { chunks: notes.length, sources: available.size, total: questions.length, scorable: 0,
    missing: 0, hit1: 0, hit3: 0, hit5: 0, hit10: 0 };
  const seen = new Set();
  for (const { id, question, evidence } of questions) {
    if (!id || seen.has(id) || typeof question !== "string" || !question.trim() ||
        !Array.isArray(evidence) || !evidence.length || !evidence.every(n => Number.isSafeInteger(n) && n > 0)) {
      throw Error("Invalid or repeated evaluation question");
    }
    seen.add(id);
    if (!evidence.some(n => available.has(n))) { result.missing++; continue; }
    result.scorable++;
    const hits = index.rank(notes, question, { project: "eval", limit: 10, distinct: true });
    for (const k of [1, 3, 5, 10]) {
      if (hits.slice(0, k).some(row => evidence.includes(row.number))) result["hit" + k]++;
    }
  }
  result.top3Percent = result.scorable ? +(100 * result.hit3 / result.scorable).toFixed(2) : null;
  result.met = !result.missing && result.hit3 * 100 >= 95 * result.total;
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { chunks: { type: "string" }, questions: { type: "string" },
    strict: { type: "boolean" } } });
  if (!values.chunks) throw Error("Expected --chunks <connector.jsonl>.");
  const rows = fs.readFileSync(values.chunks, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line, i) => {
    try { return JSON.parse(line); }
    catch { throw Error("Invalid GitHub chunk on line " + (i + 1)); }
  });
  const path = values.questions || new URL("../../../bench/github_history/questions.json", import.meta.url);
  let questions;
  try { questions = JSON.parse(fs.readFileSync(path, "utf8")); }
  catch { throw Error("Unable to read evaluation questions"); }
  const result = evaluate(rows, questions);
  console.log(JSON.stringify(result));
  if (values.strict && !result.met) process.exitCode = 1;
}
