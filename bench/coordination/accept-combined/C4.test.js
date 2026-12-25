// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// T7 (claude-d, updateQty) + T4 (claude-b, itemCount) + T1 (claude-a, removeItem) + T10 (claude-e, hasItem).
import { test } from "node:test";
import assert from "node:assert/strict";
import { removeItem, updateQty, itemCount, hasItem } from "../src/index.js";
test("C4 cart helpers compose", () => {
  const cart = { items: [{ id: "a", price: 1, qty: 1 }, { id: "b", price: 1, qty: 1 }] };
  const next = removeItem(updateQty(cart, "a", 5), "b");
  assert.equal(itemCount(next), 5);
  assert.equal(hasItem(next, "b"), false);
  assert.equal(hasItem(cart, "b"), true, "does not mutate");
});
