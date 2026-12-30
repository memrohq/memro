// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// LoCoMo is held out. Never emit the text, IDs or per-question results.
// Compare the same labeled evidence in each conversation, without an answer model.
// node cli/bench/light-holdout.mjs locomo10.json baseline.mjs
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { createSearch } from "../src/local-search.js";

const baseline = await import(pathToFileURL(process.argv[3]));
const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const groups = new Map();
const newScores = () => ({ hits: 0, recall: 0 });
function record(key, gold, first, second) {
  if (!groups.has(key)) groups.set(key, { questions: 0, before: newScores(), after: newScores() });
  const group = groups.get(key);
  group.questions++;
  for (const [scores, hits] of [[group.before, first], [group.after, second]]) {
    const matched = hits.filter(hit => gold.has(hit.id)).length;
    scores.hits += Number(matched > 0);
    scores.recall += matched / gold.size;
  }
}
for (const { conversation, qa } of data) {
  const items = [];
  let now = 0;
  for (let n = 1; conversation["session_" + n]; n++) {
    const date = conversation["session_" + n + "_date_time"];
    const [time, day] = date.split(" on ");
    const stamp = Date.parse(day.replace(",", "") + " " + time + " UTC");
    now = Math.max(now, stamp);
    for (const turn of conversation["session_" + n]) {
      const caption = turn.blip_caption ? " [shares a photo: " + turn.blip_caption + "]" : "";
      const content = turn.speaker + ": " + turn.text + caption;
      items.push({ id: turn.dia_id, content, created_at: new Date(stamp).toISOString() });
    }
  }
  const ids = new Set(items.map(row => row.id));
  const before = baseline.createSearch({ immutable: true });
  const after = createSearch({ immutable: true });
  for (const q of qa) {
    if (![1, 2, 3, 4].includes(q.category)) continue;
    const gold = new Set((q.evidence || []).filter(id => ids.has(id)));
    if (!gold.size) continue;
    const query = q.question.slice(0, 500);
    const options = { now, limit: 3 };
    const a = before.rank(items, query, options);
    const b = after.rank(items, query, options);
    record(q.category, gold, a, b);
    record("all", gold, a, b);
  }
}
for (const group of groups.values()) {
  for (const scores of [group.before, group.after]) scores.recall /= group.questions;
}
console.log(JSON.stringify(Object.fromEntries(groups), null, 2));
