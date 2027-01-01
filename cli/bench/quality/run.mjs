// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { parseArgs } from "node:util";
import { evaluateCoding, measureRecall } from "./recall.mjs";
import { measureHistory } from "./history.mjs";
import { offlineDrill } from "./offline.mjs";

const { values } = parseArgs({ options: {
  rounds: { type: "string", default: "20" }, strict: { type: "boolean" }, history: { type: "boolean" },
} });
const rounds = Number(values.rounds);
const offline = await offlineDrill({ rounds });
const coding = evaluateCoding();
const keyword = measureRecall();
const history = values.history ? measureHistory() : undefined;
const checks = [];
function budget(metric, actualMs, targetMs) {
  checks.push({ metric, actualMs, targetMs, met: Number.isFinite(actualMs) && actualMs <= targetMs });
}
budget("first save and recall", offline.firstRecallMs, 60000);
budget("coordinator startup", offline.coldMs, 2000);
budget("one-note HTTP recall p95", offline.oneNoteHttp.p95Ms, 150);
budget("ten competing claim requests p95", offline.contention.requests.p95Ms, 25);
for (const [event, target] of Object.entries({ UserPromptSubmit: 150, PreToolUse: 50, PostToolUse: 100 })) {
  budget(event + " process p95", offline.hooks[event].process.p95Ms, target);
}
const correctness = coding.top1 === coding.questions && coding.forbidden === 0;
const unmeasured = ["held-out coding recall with full evidence", "human onboarding", "cross-machine coordination",
  "24-hour soak", "hosted latency, availability and disaster recovery"];
console.log(JSON.stringify({ platform: process.platform, node: process.version, coding, history, keyword,
  offline, checks, unmeasured }, null, 2));
if (!correctness || (values.strict && (rounds < 20 || checks.some(c => !c.met)))) process.exitCode = 1;
