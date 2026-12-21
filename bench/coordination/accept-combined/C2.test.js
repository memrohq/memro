// T8 (claude-d, formatCart) + T5 (claude-b, separators): formatCart must use the shared formatPrice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCart } from "../src/index.js";
test("C2 formatCart uses separators", () => {
  assert.equal(formatCart({ items: [{ id: "a", price: 100000, qty: 2 }] }), "a x2: $2,000.00");
});
