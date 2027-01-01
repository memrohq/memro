// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { agentRows } from "../src/cli.js";
import { LocalBoard } from "../src/terminal-board.js";

const file = { machine: "laptop", expires_at: "2099-01-01T00:00:00Z", resource: "repo/cart", lease_id: "first", session_id: "bob" };
const now = 100000;
const make = () => new LocalBoard(agentRows, "alice");

test("local board snapshots, scoped chat, changes and narrow terminal", () => {
  const b = make();
  b.update({ claims: [file], intents: [{ id: "1", session_id: "bob", resource: "inbox/alice", intent: "hello" }] }, now);
  const screen = () => b.frame(90, 12, false, now).split("\r\n");
  assert.deepEqual(screen().slice(0, -2), ["Memro  [Agents]  Feed  Chat", "Local", "laptop",
    "  bob · bob · no recent hook status", "    repo/cart · laptop · expires 2099-01-01T00:00:00Z"]);
  b.key("", "tab");
  assert.deepEqual(screen().slice(0, -2), ["Memro  Agents  [Feed]  Chat", "Local",
    "00:01:40  bob → alice", "00:01:40  bob holds repo/cart"]);
  b.key("", "tab");
  assert.deepEqual(screen().slice(0, -2), ["Memro  Agents  Feed  [Chat]", "Local", "bob → alice  hello"]);
  b.update({ claims: [], intents: [{ id: "2", session_id: "bob", resource: "inbox/eve", intent: "private" }] }, now);
  assert.doesNotMatch(screen().join(), /private|hello/);
  assert.doesNotMatch(b.feed.join(), /private/);
  assert.match(b.feed.join(), /Ended · bob holds repo\/cart/);
  assert.ok(b.frame(15, 5).split("\r\n").every(line => line.length < 15));
});

test("urgent chat requires a live exact session and keeps unconfirmed drafts", () => {
  const b = make();
  b.update({ claims: [file] });
  b.key("@");
  b.key("b");
  b.key("", "tab");
  assert.equal(b.draft, "@bob ");
  b.key("--urgent review cart");
  assert.deepEqual(b.key("", "return"), ["intent", {
    resource: "inbox/bob", session_id: "alice", intent: "URGENT: review cart", ttl_seconds: 7200,
  }]);
  b.update({ claims: [] });
  assert.equal(b.key("", "return"), undefined);
  assert.equal(b.draft, "@bob --urgent review cart");
});

test("a confirmation cannot release a replacement even for the same agent and file", () => {
  const b = make();
  b.update({ claims: [file] });
  for (const answer of ["n", "y"]) {
    b.key("r");
    b.key("repo/cart");
    assert.equal(b.key("", "return"), undefined);
    assert.match(b.frame(80, 24), /Release repo\/cart from bob\? y\/N/);
    if (answer === "n") assert.equal(b.key(answer), undefined);
    else {
      b.update({ claims: [{ ...file, lease_id: "next" }] });
      assert.deepEqual(b.key(answer), ["release", { lease_id: "first", status: "abandoned" }]);
    }
  }
});

test("waiting agents lead, display strips controls, filtering and expiry apply", () => {
  const b = make();
  b.update({ claims: [file, { ...file, lease_id: "old", resource: "expired", expires_at: new Date(now).toISOString() },
    { session_id: "zoe", resource: "agents/zoe", status: { v: 1, state: "waiting_for_you", task: "\x1b[2Jreview" } }] }, now);
  const view = b.frame(90, 24, false, now);
  assert.ok(view.indexOf("zoe") < view.indexOf("bob") && view.includes("zoe"));
  assert.doesNotMatch(view, /expired|\x1b/);
  b.key("/");
  b.key("CART");
  b.key("", "return");
  assert.doesNotMatch(b.frame(90, 24), /zoe/);
  b.key("", "escape");
  assert.match(b.frame(90, 24), /zoe/);
});
