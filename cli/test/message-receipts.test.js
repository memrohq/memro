// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, send, waitForPickup } from "../src/cli.js";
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
  const msg = { session_id: "codex:sender", resource: "inbox/codex:peer", intent: "review", ttl_seconds: 60 };
  const tracked = post("intent", {...msg, receipt_requested: true});
  const plain = post("intent", msg);
  const expired = post("intent", {...msg, receipt_requested: true});
  const ids = [tracked.id, plain.id];
  const acknowledge = routes["POST /coordination/message-receipts"];
  for (const session_id of [null, 5, ["codex:peer"], {}, "", " "]) {
    assert.equal(acknowledge({ids, session_id})[0], 400);
  }
  for (const invalid of [null, [], tracked.id, [tracked.id, 1], [tracked.id, "bad"], Array(51).fill(tracked.id)]) {
    assert.equal(acknowledge({ids: invalid, session_id:"codex:peer"})[0], 400);
  }
  post("message-receipts", {ids, session_id:"codex:other"});
  assert.equal(tracked.received_at, undefined);
  post("message-receipts", {ids, session_id:"codex:peer"});
  const at = tracked.received_at;
  assert.ok(at);
  now += 2000;
  post("message-receipts", {ids, session_id:"codex:peer"});
  assert.equal(tracked.received_at,at);
  assert.equal(plain.received_at, undefined);
  const active = routes["GET /coordination/active"];
  for (const resource of [undefined, msg.resource]) {
    for (const session_id of [undefined, "codex:other", ["codex:peer"], "codex:sender", "codex:peer"]) {
      const row = active({session_id, resource})[1].intents.find(m => m.id === tracked.id);
      const participant = session_id === "codex:peer" || session_id === "codex:sender";
      assert.equal(row.receipt_requested, participant ? true : undefined);
      assert.equal(row.received_at, participant ? at : undefined);
    }
  }
  assert.ok(await waitForPickup("codex:peer",tracked.id,1,async route => {
    assert.equal(route,"/coordination/active?resource=inbox%2Fcodex%3Apeer");
    return active({session_id:"codex:sender"})[1].intents;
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

test("pickup discards late confirmations and cancels a stalled read", {timeout: 3000}, async () => {
  let signal;
  assert.equal(await waitForPickup("peer", "one", 0.05, async (_, s) => {
    signal = s;
    return new Promise(() => {});
  }), false);
  assert.ok(signal.aborted);
  assert.equal(await waitForPickup("peer", "one", 0.02, async () => {
    // Delay even the timer so that the response settles before its callback.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    return [{resource:"inbox/peer",id:"one",receipt_requested:true,received_at:new Date().toISOString()}];
  }), false);
});

for (const stage of ["enqueue", "lookup", "poll", "success"]) {
  test("send --wait uses a single deadline and one POST at " + stage, {timeout: 6000}, async t => {
    const previous = process.exitCode;
    t.after(() => { process.exitCode = previous; });
    let posts = 0, signal;
    const output = [];
    const msg = { id: "one", resource: "inbox/peer", receipt_requested: true };
    t.mock.method(globalThis, "fetch", async (url, opts) => {
      if (opts.method === "POST") {
        posts++;
        signal = opts.signal;
        assert.equal(JSON.parse(opts.body).session_id, "codex:sender");
        if (stage === "enqueue") return new Promise(() => {});
        return Response.json(msg);
      }
      assert.equal(opts.signal, signal);
      if (url.includes("agents%2F")) return new Promise(() => {});
      assert.equal(opts.headers["X-Session-Id"], "codex:sender");
      if (stage === "poll") return new Promise(() => {});
      return Response.json({intents:[{...msg,received_at:new Date().toISOString()}]});
    });
    const start = performance.now();
    const pending = send({api:"http://api", key:"k", args:["peer","hello"], from:"codex:sender",
      waitSeconds:stage === "lookup" ? 2 : 0.4}, {has:() => false, log:line => output.push(line)});
    if (stage === "enqueue") {
      await assert.rejects(pending, /may have been queued/);
      assert.deepEqual(output, []);
    } else {
      await pending;
      if (stage === "success") assert.match(output.at(-1), /picked up/);
      else {
        assert.equal(process.exitCode, 2);
        assert.match(output.at(-1), /unconfirmed/);
      }
    }
    assert.equal(posts, 1);
    assert.ok(signal.aborted);
    assert.ok(performance.now() - start < (stage === "lookup" ? 3500 : 1900));
  });
}
