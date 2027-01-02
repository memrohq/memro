// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import test from "node:test";
import { codingLinks } from "../src/coding-graph.js";

test("graph keeps the original direction, case and exact evidence line", () => {
  for (const [phrase, relation, reverse] of [
    ["depends on", "depends_on", false],
    ["uses", "uses", false],
    ["implements", "implements", false],
    ["implemented by", "implemented_by", false],
    ["implemented", "implemented_by", true],
    ["replaces", "replaces", false],
    ["contradicts", "contradicts", false],
    ["decided by", "decided_by", false],
    ["decided to use", "decided_by", true],
    ["assigned to", "assigned_to", false],
    ["tested by", "tested_by", false],
    ["affects", "affects", false],
  ]) {
    assert.deepEqual(codingLinks("Header\r\n\r\nAuth " + phrase + " Billing."), [
      { from: reverse ? "Billing" : "Auth", to: reverse ? "Auth" : "Billing", relation, line: "3" },
    ]);
  }
});

test("abstain on ambiguity, questions, code blocks and unsafe tokens", () => {
  for (const text of ["They implemented Billing", "Auth depends on X and Y", "Auth might depend on Billing",
    "If Auth uses Billing", "Auth uses Billing?", "Auth uses Auth", "Auth uses ../secrets",
    "Auth uses <script>", "Auth uses a\x1b[31m", "Auth uses https://example.com",
    "```\nAuth uses Billing\n```", "Auth uses " + "x".repeat(121), "Auth uses X. Auth uses Y.",
    "Auth no longer uses Billing", "Auth depends on X or Y", "Auth uses nobody", null]) {
    assert.deepEqual(codingLinks(text), [], text);
  }
  assert.equal(codingLinks("Auth uses Billing\n".repeat(30)).length, 8);
  assert.deepEqual(codingLinks("\n".repeat(64) + "Auth uses Billing"), []);
});
