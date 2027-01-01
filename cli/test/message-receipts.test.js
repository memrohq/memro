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
  const expired = post("intent", {...msg, intent: "expires first", receipt_requested: true});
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
    null, {...msg,received_at:"invalid"}, {...msg,received_at:1}, {...msg,received_at:"1"},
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
  test("send --wait uses a single deadline and one POST at " + stage, { timeout: 15000 }, async t => {
    const previous = process.exitCode;
    t.after(() => { process.exitCode = previous; });
    // Drive both clocks explicitly. A busy Windows runner can spend longer
    // than the entire short-wait budget just starting the first request.
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const waitSeconds = stage === "lookup" ? 2 : 1;
    const calls = [], output = [];
    const msg = { id: "one", resource: "inbox/peer", receipt_requested: true };
    t.mock.method(globalThis, "fetch", async (url, opts) => {
      const phase = opts.method === "POST" ? "enqueue" : url.includes("agents%2F") ? "lookup" : "poll";
      calls.push({ phase, opts });
      if (phase === stage) {
        now = waitSeconds * 1000;
        t.mock.timers.tick(now);
        return new Promise(() => {});
      }
      if (phase === "enqueue") return Response.json(msg);
      return Response.json({ intents: [{ ...msg, received_at: new Date().toISOString() }] });
    });
    const pending = send({ api: "http://api", key: "k", args: ["peer", "hello"], from: "codex:sender",
      waitSeconds }, { has: () => false, log: line => output.push(line) });
    if (stage === "enqueue") {
      await assert.rejects(pending, /may have been queued/);
      assert.deepEqual(output, []);
    } else {
      await pending;
      if (stage === "success") {
        assert.equal(now, 0);
        assert.equal(process.exitCode, previous);
        assert.match(output.at(-1), /picked up/);
      } else {
        assert.equal(process.exitCode, 2);
        assert.match(output.at(-1), /unconfirmed/);
      }
    }
    const expected = stage === "enqueue" ? ["enqueue"] : ["enqueue", stage === "lookup" ? "lookup" : "poll"];
    assert.deepEqual(calls.map(c => c.phase), expected);
    const { signal, body } = calls[0].opts;
    assert.equal(JSON.parse(body).session_id, "codex:sender");
    for (const { phase, opts } of calls) {
      assert.equal(opts.signal, signal);
      if (phase === "poll") assert.equal(opts.headers["X-Session-Id"], "codex:sender");
    }
    assert.ok(signal.aborted);
  });
}

test("offline tracked retries preserve pickup and separate users, inboxes, content and expiry", () => {
  let now = Date.now();
  const { routes } = createCoordinator({ now: () => now });
  const message = { session_id: "codex:sender", resource: "inbox/peer", intent: "review", receipt_requested: true };
  const post = changes => routes["POST /coordination/intent"]({ ...message, ...changes });
  const send = changes => post(changes)[1];
  const first = send({ ttl_seconds: 60 });
  now += 1000;
  assert.equal(send().id, first.id);
  routes["POST /coordination/message-receipts"]({ session_id: "peer", ids: [first.id] });
  const received = first.received_at;
  assert.ok(received);
  now += 61000;
  const retry = send();
  assert.equal(retry.id, first.id);
  assert.equal(retry.received_at, received);
  assert.equal(routes["GET /coordination/active"]({})[1].intents.length, 1);
  for (const changes of [{ session_id: "other" }, { resource: "inbox/other" }, { intent: "another" },
    { receipt_requested: false }]) assert.notEqual(send(changes).id, first.id);
  for (const session_id of ["user", ""]) assert.notEqual(send({ session_id }).id, send({ session_id }).id);
  const expired = send({ intent: "expires", ttl_seconds: 60 });
  now += 60000;
  assert.notEqual(send({ intent: "expires" }).id, expired.id);
  now += 478000;
  assert.notEqual(send().id, first.id);
  assert.equal(post({ intent: "x".repeat(2001) })[0], 400);
  assert.equal(post({ session_id: "x".repeat(201) })[0], 400);
  assert.equal(post({ resource: "inbox/" })[0], 400);
});

test("only a matching immediate receipt confirms pickup and avoids a second wake", async t => {
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  const valid = { id: "one", session: "codex:sender", resource: "inbox/peer", intent: "review",
    receipt_requested: true, received_at: new Date().toISOString() };
  let reply, calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json(reply); });
  for (const patch of [{}, { session_id: "codex:sender", session: undefined }, { session: "other" }, { id: "" },
    { resource: "inbox/other" }, { intent: "other" }, { receipt_requested: false }, { received_at: "bad" }]) {
    reply = { ...valid, ...patch };
    calls = 0;
    process.exitCode = 0;
    const lines = [];
    await send({ api: "http://api", key: "k", args: ["peer", "review"], from: "codex:sender", waitSeconds: 5 },
      { has: () => false, log: line => lines.push(line) });
    const ok = patch.session_id === "codex:sender" || !Object.keys(patch).length;
    assert.equal(process.exitCode, ok ? 0 : 2);
    assert.equal(calls, 1);
    assert.equal(lines.length, 1);
    assert.match(lines[0], ok ? /already picked up/ : /unconfirmed/);
  }
});
