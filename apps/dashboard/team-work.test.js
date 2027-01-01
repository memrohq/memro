// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { percent, workCSV, workReport } from "./src/lib/team-work.js";

const report = {
  start: "2026-12-28",
  rows: [
    { day: "2026-12-20", project: "api", person: "a", merged: 100 },
    { day: "2026-12-21", project: "api", person: "a", merged: 1 },
    { day: "2026-12-27", project: "api", person: "a", completed: 2 },
    { day: "2026-12-28", project: "api", person: "a", merged: 2, blocks: 1, stale: 1 },
    { day: "2027-01-03", project: "api", person: "a", completed: 1, blocks: 9, conflicts: 4, premerge: 2 },
    { day: "2027-01-03", project: "api", person: "b", conflicts: 1, resolved: 3 },
    { day: "2027-01-03", project: "api2", person: "a", completed: 5 },
    { day: "2027-01-03", project: "", person: "", blocks: 1, stale: 1 },
  ],
};

test("two UTC windows, exact project and person, weighted rates and blank samples", () => {
  const { current, previous, daily } = workReport(report, 7, "api", "a");
  assert.equal(previous.completed, 2);
  assert.equal(previous.merged, 1);
  assert.equal(current.completed, 1);
  assert.equal(current.merged, 2);
  assert.equal(current.resolved, 0);
  assert.equal(percent(current.stale, current.blocks), "10.0%");
  assert.equal(percent(current.premerge, current.conflicts), "50.0%");
  assert.equal(percent(previous.stale, previous.blocks), "—");
  assert.equal(percent(0, 2), "0.0%");
  assert.equal(daily.length, 7);
  assert.equal(daily[1].completed, 0);
  assert.equal(daily.at(-1).day, "2027-01-03");
});

test("unattributed samples count only in the right totals", () => {
  assert.equal(workReport(report, 7).current.blocks, 11);
  assert.equal(workReport(report, 7, "api").current.blocks, 10);
  assert.equal(workReport(report, 7, "", "unknown").current.stale, 1);
  assert.equal(workReport(report, 7, "api", "unknown").current.stale, 0);
  assert.equal(workReport(report, 30).rows.length, 60);
});

test("work CSV matches both filtered periods and escapes spreadsheet input", () => {
  const work = workReport(report, 7, "api", "a");
  const csv = workCSV(work, "api", "a").split("\n");
  assert.equal(csv.length, 15);
  assert.match(csv[1], /^"previous","2026-12-21","api","a","0","0","1"/);
  assert.match(csv.at(-1), /^"current","2027-01-03","api","a","1","0","0","4","2","0","9","0","50.0%","0.0%"$/);
  assert.match(workCSV(work, "=1", "@a"), /"'=1","'@a"/);
  assert.doesNotMatch(csv[0], /cost|usd/);
});
