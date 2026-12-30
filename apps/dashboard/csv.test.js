// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell } from "./src/lib/csv.js";

test("CSV cells can't start a spreadsheet formula", () => {
  for (const bad of ["=HYPERLINK(\"x\")", "+1", "-2+3", "@SUM(A1)", "\t=1", "\r=1"]) assert.match(csvCell(bad), /^"'/, bad);
  assert.equal(csvCell('u_1 "x"'), '"u_1 ""x"""');
  assert.equal(csvCell(null), '""');
});
