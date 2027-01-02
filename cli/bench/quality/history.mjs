// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "../../src/child.js";
import { createSearch } from "../../src/local-search.js";

// A local proxy for coding retrieval. The existing questions label GitHub
// issues and PRs. Git has only merged PRs and their commit messages. Show
// unavailable evidence separately, never add the reference answers to search.
export function historyCorpus() {
  const root = new URL("../../../", import.meta.url);
  const questions = JSON.parse(fs.readFileSync(new URL("bench/github_history/questions.json", root), "utf8"));
  const git = args => execFileSync("git", args, {
    cwd: fileURLToPath(root), encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  }).trim();
  if (git(["rev-parse", "--is-shallow-repository"]) !== "false") throw Error("History needs a full checkout.");
  const revision = git(["rev-parse", "HEAD"]);
  const fields = git(["log", "--first-parent", "--format=%H%x00%cI%x00%B%x00", revision]).split("\0");
  const notes = [], prNumbers = new Set();
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const body = fields[i + 2];
    const subject = body.split("\n", 1)[0];
    const number = Number(subject.match(/^Merge pull request #(\d+)\b/)?.[1] ?? subject.match(/\(#(\d+)\)$/)?.[1]);
    if (!number) continue;
    const content = body.replace(/^Merge pull request #\d+.*\n/, "").replace(/^Co-authored-by:.*$/gim, "").trim();
    if (!content) continue;
    prNumbers.add(number);
    notes.push({ id: fields[i].trim(), pr: number, created_at: fields[i + 1], content, project_id: "memro" });
  }
  return { questions, notes, prNumbers, revision };
}

export function measureHistory() {
  const { questions, notes, prNumbers, revision } = historyCorpus();
  const search = createSearch({ immutable: true });
  let scorable = 0, top1 = 0, top3 = 0;
  for (const { question, evidence } of questions) {
    if (!evidence.some(n => prNumbers.has(n))) continue;
    scorable++;
    const results = search.rank(notes, question, { project: "memro", limit: 3 });
    top1 += Number(evidence.includes(results[0]?.pr));
    top3 += Number(results.some(r => evidence.includes(r.pr)));
  }
  if (!scorable) throw Error("No labeled PRs in this Git history.");
  return { revision, messages: notes.length, questions: questions.length, scorable,
    unavailable: questions.length - scorable, top1, top3 };
}
