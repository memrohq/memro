// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, waitForPickup } from "../src/cli.js";
import { createCoordinator } from "../src/local.js";

test("send waits only on request with a bounded deadline", () => {
  assert.equal(parseArgs(["send","peer","hello"]).waitSeconds, undefined);
  const opts = parseArgs(["send","peer","hello","--wait","30","--urgent"]);
  assert.deepEqual(opts.args, ["peer","hello"]);
  assert.equal(opts.waitSeconds, 30);
  for (const value of ["0", "121", "-1", "1.5", "bad", ""]) {
    assert.throws(() => parseArgs(["send","peer","hello","--wait",value]), /120/);
  }
});

test("offline pickup requires an opted-in, unexpired message and exact recipient", async () => {
  let now = Date.now();
  const { routes } = createCoordinator({now: () => now});
  const post = (name, body) => routes["POST /coordination/" + name](body)[1];
  const msg = { resource: "inbox/codex:peer", intent: "review", ttl_seconds: 60 };
  const tracked = post("intent", {...msg, receipt_requested: true});
  const plain = post("intent", msg);
  const expired = post("intent", {...msg, receipt_requested: true});
  const ids = [tracked.id, plain.id];
  post("message-receipts", {ids, session_id:"codex:other"});
  assert.equal(tracked.received_at, undefined);
  post("message-receipts", {ids, session_id:"codex:peer"});
  const at = tracked.received_at;
  assert.ok(at);
  now += 2000;
  post("message-receipts", {ids, session_id:"codex:peer"});
  assert.equal(tracked.received_at,at);
  assert.equal(plain.received_at, undefined);
  assert.ok(await waitForPickup("codex:peer",tracked.id,1,async route => {
    assert.equal(route,"/coordination/active?resource=inbox%2Fcodex%3Apeer");
    return routes["GET /coordination/active"]({})[1].intents;
  }));
  now += 61000;
  post("message-receipts",{ids:[expired.id], session_id:"codex:peer"});
  assert.equal(expired.received_at,undefined);
});

test("unrelated, untracked and malformed responses never confirm pickup", async () => {
  const msg = {resource:"inbox/peer",id:"one",receipt_requested:true,received_at:new Date().toISOString()};
  assert.equal(await waitForPickup("peer","one",0.05,async () => [
    {...msg, id:"two"}, {...msg,resource:"inbox/elsewhere"}, {...msg,receipt_requested:false},
    {...msg,received_at:"invalid"},
  ]),false);
});
