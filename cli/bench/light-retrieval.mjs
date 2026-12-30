// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Usage: node cli/bench/light-retrieval.mjs longmemeval_s_cleaned.json [cli/src/local-search.js]
// Local keyword retrieval only. Output contains IDs and ranks, never conversation text.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

if (isMainThread) {
  const questions = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const module = process.argv[3] ? pathToFileURL(process.argv[3]) : new URL("../src/local-search.js", import.meta.url);
  let next = 0;
  const rows = new Array(questions.length);
  const jobs = Math.min(questions.length, Number(process.env.MEMRO_BENCH_JOBS || 2));
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw Error("Use 1 to 8 workers and a nonempty dataset.");
  await Promise.all(Array.from({ length: jobs }, () => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: module.href });
    worker.on("error", reject);
    worker.on("exit", code => code ? reject(Error("Worker exited " + code)) : resolve());
    function send() {
      if (next === questions.length) return worker.postMessage(null);
      const index = next++;
      worker.postMessage({ index, question: questions[index] });
      questions[index] = null;
    }
    worker.on("message", ({ index, row }) => {
      rows[index] = row;
      send();
    });
    send();
  })));
  if (rows.filter(Boolean).length !== rows.length) throw Error("Incomplete evaluation");
  for (const row of rows) console.log(JSON.stringify(row));
  const scored = rows.filter(row => row.evidence);
  const avg = fn => scored.reduce((sum, row) => sum + fn(row), 0) / scored.length;
  const summary = { total: rows.length, scored: scored.length, unmarked: rows.length - scored.length };
  for (const k of [1, 3, 5, 10]) {
    summary["hit@" + k] = scored.filter(row => row.ranks.some(rank => rank <= k)).length;
    summary["recall@" + k] = avg(row => row.ranks.filter(rank => rank <= k).length / row.evidence);
  }
  console.error(JSON.stringify(summary));
} else {
  const { createSearch } = await import(workerData);
  parentPort.on("message", message => {
    if (!message) return parentPort.close();
    const { index, question: q } = message;
    const items = [], gold = new Set();
    // Pair adjacent user and assistant turns, as in local_retrieval.py.
    for (const [n, session] of q.haystack_sessions.entries()) {
      const created_at = timestamp(q.haystack_dates[n]).toISOString();
      for (let i = 0; i < session.length;) {
        const turn = session[i++], user = turn.role === "user";
        let text = (user ? "User: " : "Assistant: ") + turn.content;
        let marked = turn.has_answer;
        if (user && session[i]?.role === "assistant") {
          const reply = session[i++];
          text += "\nAssistant: " + reply.content;
          marked ||= reply.has_answer;
        }
        const chars = text.length > 9500 ? [...text] : null;
        for (let j = 0; j < (chars || text).length; j += 9500) {
          const content = chars ? chars.slice(j, j + 9500).join("") : text;
          items.push({ id: String(items.length), content, created_at, project_id: "eval" });
          if (marked) gold.add(content);
        }
      }
    }
    const query = process.env.MEMRO_BENCH_FOCUS === "1" ? focusQuestion(q.question) : q.question;
    const hits = createSearch().rank(items, query, { project: "eval", limit: 10, now: +timestamp(q.question_date) });
    const ranks = [], seen = new Set();
    hits.forEach(({ content }, i) => {
      if (gold.has(content) && !seen.has(content)) ranks.push(i + 1);
      seen.add(content);
    });
    parentPort.postMessage({ index, row: { id: q.question_id, type: q.question_type, items: items.length,
      evidence: gold.size, returned: hits.length, ranks } });
  });
}

// Treat the dataset's calendar as local time, including for relative-day queries.
function timestamp(value) {
  const [day, , time] = value.split(" ");
  return new Date(day.replaceAll("/", "-") + "T" + time);
}

// Experimental comparison only. Quantity phrases sometimes dominate the
// subject of the question and sometimes distinguish the desired evidence.
function focusQuestion(query) {
  const focus = query.replace(/\bhow (?:many|much)(?: (?:total|different|distinct))?(?: (?:times|types|kinds|days|weeks|months|years|hours|minutes))?(?: of)?\b/ig, " ")
    .replace(/\b(?:in total|the total number of|the number of|the name of|have i mentioned|did i mention|how long|how often)\b/ig, " ").trim();
  return focus.split(/\s+/).length >= 3 ? focus : query;
}
