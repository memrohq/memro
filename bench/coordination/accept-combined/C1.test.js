// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// T3 (claude-a, currency symbol) + T5 (claude-b, thousands separators): both rewrite formatPrice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPrice } from "../src/index.js";
test("C1 symbol and separators together", () => {
  assert.equal(formatPrice(123456789, "€"), "€1,234,567.89");
});
