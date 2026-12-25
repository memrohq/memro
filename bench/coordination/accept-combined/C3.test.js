// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// T9 (claude-e, totalWithTax) + T2 (claude-c, total takes options): tax still applies to the plain total.
import { test } from "node:test";
import assert from "node:assert/strict";
import { total, totalWithTax } from "../src/index.js";
test("C3 tax on top of the changed total", () => {
  const cart = { items: [{ id: "a", price: 999, qty: 1 }] };
  assert.equal(total(cart, { percentOff: 10 }), 899);
  assert.equal(totalWithTax(cart, 10), 1099);
});
