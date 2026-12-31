// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Replay the two-publish ordering check against the actual Node routes.
import assert from "node:assert/strict";
import { createCoordinator } from "../../../cli/src/local.js";

const resource = "demo/total.js";
let coordinator = createCoordinator();
const call = (op, session_id, args = {}) => {
  const [code, body] = coordinator.routes["POST /coordination/" + op]({ resource, session_id, ...args });
  assert.equal(code, 200);
  return body;
};
const restart = () => {
  coordinator = createCoordinator({ initial: JSON.parse(JSON.stringify(coordinator.snapshot())) });
};

for (const summary of ["one", "two"]) assert.ok(call("handoff", "A", { summary }).handed_off);
restart();
const offer = call("claim", "B");
assert.equal(offer.handoff_summary, "one");
assert.ok(offer.handoff_id);
restart();
assert.ok(call("release", "B", {
  lease_id: offer.lease_id, handoff_ack: offer.handoff_id, status: "completed",
}).released);
restart();
assert.equal(call("claim", "B").handoff_summary, "two");
console.log("Restored both notes and acknowledged the first in order.");
