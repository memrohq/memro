// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Offline spot checks on pre-existing Git history. Labels identify commits,
// not exact answer-bearing lines. Never fetch or execute the projects here.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { historyCorpus } from "./history.mjs";
import { search, now } from "./evidence.mjs";
import { fitRecallBudget } from "../../src/recall-budget.js";
import { packContext } from "./pack-evidence.mjs";

const external = {
  "p-limit": {
    head:"a8a6fbec4e0e866d6d779b10889bb4f5567e70eb", size:84,
    questions:[
      ["Why can iterating in limit.map cause unhandled rejections?", "9df0d27f"],
      ["Which fix handles clearing the limitFunction queue?", "f3e7f9ba"],
      ["Which change prevents deadlocks by documenting recursive limiters?", "24503f92"],
      ["Which test checks sharing context between tasks?", "ce9d71cf"],
      ["When did map accept non-array iterables and gain the index parameter?", "d76231b4", "2aeffd47"],
      ["What introduced rejectOnClear and which change fixed queue clearing?", "8907801f", "f3e7f9ba"],
    ],
  },
  ky: {
    head:"1feef4d0774c3704a5bf1e36f3c9f4e10367b72a", size:100,
    questions:[
      ["Which hook can adjust options before another retry?", "242c3272"],
      ["What addressed flaky timeout tests on retries?", "1feef4d0"],
      ["Which change checks onDownloadProgress before sending a request?", "6e275943"],
      ["Which change reports the sent request on TimeoutError?", "619c4276"],
      ["Which fixes reject a null hook list and an array of hooks?", "33462fcb", "16b5936d"],
      ["What happens to beforeError on a beforeRetry abort?", "55599c89"],
    ],
  },
};

export function compareHistory(project, items, questions, budget) {
  const report = { project, budget, questions:questions.length, available:0, retrieved:0, baseline:0,
    candidate:0, wins:[], losses:[] };
  for (const [index,[query,...expected]] of questions.entries()) {
    if (!expected.length || expected.some(id => !items.some(row => row.id === id))) continue;
    report.available++;
    const ranked = search({ items, project, query });
    const covers = rows => expected.every(id => rows.some(row => row.id === id));
    const before = covers(fitRecallBudget(ranked,budget).results);
    const after = covers(packContext(query,ranked,budget,now).results);
    report.retrieved += Number(covers(ranked));
    report.baseline += Number(before);
    report.candidate += Number(after);
    if (before !== after) (after ? report.wins : report.losses).push(index+1);
  }
  return report;
}

function externalCorpus(name, file) {
  const { head, size, questions } = external[name];
  const data = JSON.parse(fs.readFileSync(file,"utf8"));
  if (data.length !== size || data[0].id !== head || new Set(data.map(row=>row.id)).size !== size)
    throw Error("Expected the documented commit snapshot for " + name);
  const items = data.map(({ id, content, created_at }) => ({ id, content, created_at, project_id:name }));
  const resolved = questions.map(([query,...refs]) => [query, ...refs.map(prefix => {
    const matches = items.filter(row => row.id.startsWith(prefix));
    if (matches.length !== 1) throw Error("Missing or ambiguous reference " + prefix);
    return matches[0].id;
  })]);
  return [name, items, resolved];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { notes, questions, revision } = historyCorpus();
  const ids = new Map(notes.map(note => [note.pr,note.id]));
  const corpora = [["memro",notes,questions.map(q => [q.question,...q.evidence.map(n => ids.get(n))])]];
  if (process.argv.length === 4) {
    corpora.push(externalCorpus("p-limit",process.argv[2]),externalCorpus("ky",process.argv[3]));
  } else if (process.argv.length !== 2) throw Error("Supply both p-limit.json and ky.json or neither");
  console.log(JSON.stringify({ revision }));
  for (const corpus of corpora) for (const budget of [180,512]) {
    console.log(JSON.stringify(compareHistory(...corpus,budget)));
  }
}
