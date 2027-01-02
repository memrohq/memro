// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { coordinatorHome, trackCoordinator } from "../test-support/coordinator.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Isolate HOME so tests never touch the real ~/.memro.
const HOME = coordinatorHome(test, "memro-local-test-");
const { adoptCloudClaims, createCoordinator, createSyncModeController, messageWakeTargets, nextStreamRetry, createStreamRetryBackoff, normalize, overlaps, serve, readLocal } = await import("../src/local.js");
const { messageWakeOutcomes } = await import("../src/message-wake.js");

const call = (c, route, body = {}) => c.routes[route](body);

test("a checkout move retires the superseded checkout even if an old sync arrives late", () => {
  let now = 10000;
  const c = createCoordinator({now:()=>now});
  const session = "reviewer", resource = "agents/"+session;
  const report = (checkout, time) => ({state:"working", checkout, event_at_ms:time});
  const visit = {machine:"cloud",resource,session,repo_id:"b",status:report("/b@host",9000),
    updated_at:new Date(15000).toISOString()};
  const file = {machine:"cloud",resource:"b/file",session,repo_id:"b"};
  const peer = {...visit,session:"owner",resource:"agents/owner"};
  const presence = [visit,file,peer];
  const rows = () => call(c,"GET /coordination/active")[1].claims;
  c.syncPayload("local").done({presence});
  const late = c.syncPayload("local");
  assert.ok(rows().some(r=>r.status?.checkout==="/b@host" && r.session_id===session));
  call(c,"POST /coordination/claim",{resource,session_id:session,repo_id:"a",status:report("/a@host",now)});
  const check = () => {
    assert.deepEqual(rows().filter(r=>r.resource===resource).map(r=>r.status.checkout),["/a@host"]);
    assert.ok(rows().some(r=>r.resource===file.resource));
    assert.ok(rows().some(r=>r.resource===peer.resource));
  };
  check();
  late.done({presence});
  check();
  const legacy = {...visit, status:{state:"working", checkout:"/b@host"}};
  c.syncPayload("local").done({presence:[legacy,file,peer]});
  check();
  const stale = call(c,"POST /coordination/claim",{resource,session_id:session,repo_id:"b",status:visit.status});
  assert.equal(stale[1].ignored,true);
  check();
  now += 1000;
  call(c,"POST /coordination/claim",{resource,session_id:session,status:{...report("/a@host",now),state:"finished"}});
  call(c,"POST /coordination/release",{resource,session_id:session});
  c.syncPayload("local").done({presence});
  check();
  now += 1000;
  call(c,"POST /coordination/claim",{resource,session_id:session,repo_id:"b",status:report("/b@host",now)});
  assert.deepEqual(rows().filter(r=>r.resource===resource).map(r=>r.status.checkout),["/b@host"]);
});

test("overlaps and normalize match the server's rules", () => {
  assert.ok(overlaps("repo/a", "repo/a/b.js"));
  assert.ok(overlaps("repo/a/b.js", "repo/a"));
  assert.ok(!overlaps("repo/a", "repo/ab"));
  assert.ok(!overlaps("https://x.com/a", "https://x.com/a/b"));
  assert.equal(normalize(" ./repo//a/./b.js "), "repo/a/b.js");
  assert.equal(normalize("https://x.com//a"), "https://x.com//a");
});

test("one holder per file and per folder tree; your own claims extend", () => {
  let t = 0;
  const c = createCoordinator({ now: () => t });
  assert.equal(call(c, "POST /coordination/claim", { resource: "repo/a.js", session_id: "s1" })[1].granted, true);
  const [, denied] = call(c, "POST /coordination/claim", { resource: "repo/a.js", session_id: "s2", intent: "x" });
  assert.equal(denied.granted, false);
  assert.equal(denied.holder_session, "s1");
  const [, folder] = call(c, "POST /coordination/claim", { resource: "repo", session_id: "s2" });
  assert.equal(folder.granted, false);
  assert.equal(folder.holder_resource, "repo/a.js");
  assert.equal(call(c, "POST /coordination/claim", { resource: "repo/a.js", session_id: "s1" })[1].granted, true, "re-claim extends");
  assert.equal(call(c, "POST /coordination/claim", { resource: "repo/b.js", session_id: "s2" })[1].granted, true, "a sibling is free");
  t += 901_000; // past the default 15 minute hold
  assert.equal(call(c, "POST /coordination/claim", { resource: "repo/a.js", session_id: "s2" })[1].granted, true, "expired leases free the file");
});

test("a file outliving its agent lease stops using that tool name", () => {
  let now = 100;
  const c = createCoordinator({ now: () => now });
  const claim = (session_id,resource,args) => call(c,"POST /coordination/claim",{session_id,resource,...args})[1];
  claim("owner","shop/src");
  claim("owner","agents/owner",{ status:{tool:"Codex"}, ttl_seconds:1 });
  assert.equal(claim("peer","shop/src/file").holder,"Codex");
  now += 1000;
  assert.equal(claim("peer","shop/src/file").holder,"Local agent");
  claim("owner","agents/owner",{ status:{tool:"bad\nname"} });
  assert.equal(claim("peer","shop/src/file").holder,"Local agent");
});

test("local claim waits sync with the actual holder and exclude hook probes", () => {
  const c = createCoordinator();
  const claim = (body) => call(c, "POST /coordination/claim", body);
  claim({ resource: "repo/src", session_id: "a" });
  claim({ resource: "repo/src/file", session_id: "b", hook_probe: true });
  claim({ resource: "repo/src/file", session_id: "c" });
  assert.deepEqual(c.syncPayload("m1").payload.events,
    [{ session: "c", tool: "claim", outcome: "deny", resource: "repo/src/file", holder: "a", repo_id: "" }]);
});

test("the local active list returns the same structured status object as the cloud", () => {
  const c = createCoordinator();
  const status = { v: 1, state: "working", state_since: "2026-12-07T10:00:00Z", changed_files: [{ path: "repo/a.js", lines: ["1-2"] }], conflicts: [] };
  call(c, "POST /coordination/claim", { resource: "agents/codex:s1", session_id: "codex:s1", intent: "working · repo — task", status });
  const [, active] = call(c, "GET /coordination/active");
  const claim = active.claims.find((item) => item.resource === "agents/codex:s1");
  assert.deepEqual(claim.status, status);
});

test("finished agent cards survive local release, sync to cloud history, and expire after seven days", () => {
  let now = Date.parse("2026-12-07T10:00:00Z");
  const c = createCoordinator({ now: () => now });
  const status = { v: 1, state: "finished", state_since: new Date(now).toISOString(), summary: "Done", conflicts: [], changed_files: [] };
  call(c, "POST /coordination/claim", { resource: "agents/codex:s1", session_id: "codex:s1", intent: "finished · repo — task", status });
  call(c, "POST /coordination/release", { resource: "agents/codex:s1", session_id: "codex:s1" });
  assert.equal(c.syncPayload("m1").payload.history[0].status.summary, "Done");
  assert.equal(call(c, "GET /coordination/active")[1].claims[0].status.state, "finished");
  const saved = c.snapshot();
  now += 8 * 24 * 60 * 60 * 1000;
  assert.equal(createCoordinator({ now: () => now, initial: saved }).snapshot().history.length, 0);
});

test("a hook shell exiting is not proof of an agent crash", () => {
  let now = 100;
  const c = createCoordinator({ now: () => now, isProcessAlive: () => false });
  const report = (pid) => call(c, "POST /coordination/claim", {
    resource: "agents/codex:win", session_id: "codex:win", hook_parent_pid: pid,
    status: { v: 1, state: "working" },
  });
  const state = () => call(c, "GET /coordination/active")[1].claims[0].status.state;
  for (const pid of [100, 201, 305]) {
    report(pid);
    now += 4000;
    assert.equal(state(), "working");
  }
  report(305);
  assert.equal(state(), "crashed");
});

test("a permission error checking a process is inconclusive", (t) => {
  t.mock.method(process, "kill", () => { throw Object.assign(Error("denied"), { code: "EPERM" }); });
  const c = createCoordinator();
  call(c, "POST /coordination/claim", { resource: "agents/claude-code:a", session_id: "claude-code:a",
    process_pid: 123, status: { v: 1, state: "working" } });
  assert.equal(call(c, "GET /coordination/active")[1].claims[0].status.state, "working");
});

test("the local coordinator marks a dead working agent crashed and retains its card", () => {
  let alive = true;
  let now = Date.parse("2026-12-07T10:00:00Z");
  const c = createCoordinator({ now: () => now, isProcessAlive: () => alive });
  call(c, "POST /coordination/claim", { resource: "agents/codex:s2", session_id: "codex:s2", process_pid: 321,
    intent: "working · repo — task", status: { v: 1, state: "working", state_since: new Date(now).toISOString(), summary: "" } });
  alive = false; now += 1000;
  const agent = call(c, "GET /coordination/active")[1].claims.find((item) => item.resource === "agents/codex:s2");
  assert.equal(agent.status.state, "crashed");
  assert.match(agent.status.summary, /exited unexpectedly/);
  assert.equal(c.syncPayload("m1").payload.history[0].status.state, "crashed");
});

test("private version reports survive active sync, release and crash", () => {
  for (const state of ["working", "finished", "crashed"]) {
    let alive = true;
    const c = createCoordinator({ shareIntents: false, isProcessAlive: () => alive });
    const agent = { resource: "agents/codex:s", session_id: "codex:s" };
    const hook = "1.2.3+0123456789ab";
    call(c, "POST /coordination/claim", { ...agent, process_pid: 321, status: {
      v: 1, platform: "windows", hook, task: "private", state: state === "crashed" ? "working" : state,
    } });
    if (state === "finished") call(c, "POST /coordination/release", agent);
    if (state === "crashed") alive = false;
    const { leases, history } = c.syncPayload("m").payload;
    const [{ status }] = state === "working" ? leases : history;
    assert.equal(status.state, state);
    assert.equal(status.platform, "windows");
    assert.equal(status.hook, hook);
    assert.equal("task" in status, false);
  }
});

test("release and handoff free the file, and the next claimer gets the note", () => {
  const c = createCoordinator();
  call(c, "POST /coordination/claim", { resource: "r/x.js", session_id: "s1" });
  assert.equal(call(c, "POST /coordination/release", { resource: "r/x.js", session_id: "s2" })[0], 404, "only the holder releases");
  assert.equal(call(c, "POST /coordination/handoff", { resource: "r/x.js", session_id: "s1", summary: "s1 renamed total()" })[0], 200);
  const [, next] = call(c, "POST /coordination/claim", { resource: "r/x.js", session_id: "s2" });
  assert.equal(next.granted, true);
  assert.equal(next.handoff_summary, "s1 renamed total()");
  assert.equal(next.handoff_from, "s1");
});

test("a delayed handoff cannot release a replacement or overwrite its summary", () => {
  const c = createCoordinator();
  const a = { resource: "r/x.js", session_id: "A" };
  const b = { ...a, session_id: "B" };
  const claim = who => call(c, "POST /coordination/claim", who)[1];
  const old = claim(a).lease_id;
  assert.equal(call(c, "POST /coordination/release", { ...a, lease_id: old })[0], 200);
  const current = claim(a).lease_id;
  assert.notEqual(current, old);
  const stale = { ...a, lease_id: old, summary: "obsolete" };
  assert.equal(call(c, "POST /coordination/handoff", stale)[0], 404);
  assert.equal(claim(b).granted, false);
  assert.equal(claim(a).lease_id, current);
  assert.equal(call(c, "POST /coordination/handoff", { ...a, lease_id: current, summary: "current" })[0], 200);
  assert.equal(call(c, "POST /coordination/handoff", stale)[0], 404);
  assert.equal(claim(b).handoff_summary, "current");
});

test("expired handoff IDs fail but intent-only handoffs need no lease", () => {
  let now = 0;
  const c = createCoordinator({ now: () => now });
  const a = { resource: "r/x.js", session_id: "A" };
  const [, lease] = call(c, "POST /coordination/claim", { ...a, ttl_seconds: 1 });
  now = 1000;
  assert.equal(call(c, "POST /coordination/handoff", { ...a, lease_id: lease.lease_id, summary: "expired" })[0], 404);
  assert.deepEqual(c.snapshot().handoffs, []);
  assert.equal(call(c, "POST /coordination/handoff", { ...a, summary: "intent only" })[0], 200);
  assert.equal(call(c, "POST /coordination/claim", { ...a, session_id: "B" })[1].handoff_summary, "intent only");
});

test("memro release frees a file by the lease ID that active lists", () => {
  const c = createCoordinator();
  call(c, "POST /coordination/claim", { resource: "r/x.js", session_id: "s1" });
  const [, active] = call(c, "GET /coordination/active");
  const lease = active.claims.find((l) => l.resource === "r/x.js").lease_id;
  assert.equal(call(c, "POST /coordination/release", { lease_id: "unknown" })[0], 404);
  assert.equal(call(c, "POST /coordination/release", { lease_id: lease, status: "abandoned" })[0], 200);
  assert.equal(call(c, "POST /coordination/claim", { resource: "r/x.js", session_id: "s2" })[1].granted, true);
  // A stale ID from before the reclaim never frees the new holder.
  assert.equal(call(c, "POST /coordination/release", { lease_id: lease })[0], 404);
  assert.equal(call(c, "POST /coordination/claim", { resource: "r/x.js", session_id: "s3" })[1].granted, false);
});

test("sync sends what this machine holds and takes back other machines' work", () => {
  const c = createCoordinator();
  call(c, "POST /coordination/claim", { resource: "r/a.js", session_id: "s1", intent: "editing a.js [/w@mac]" });
  call(c, "POST /coordination/events", { events: [{ session: "s2", outcome: "deny", resource: "r/a.js", holder: "s1" }] });
  const { payload, done } = c.syncPayload("m1");
  assert.equal(payload.machine_id, "m1");
  assert.equal(payload.changed, true);
  assert.deepEqual(payload.leases.map((l) => [l.resource, l.session, l.intent]), [["r/a.js", "s1", "editing a.js [/w@mac]"]]);
  assert.equal(payload.events.length, 1);
  done({
    presence: [{ machine: "m2", resource: "r/b.js", session: "codex:9", intent: "refactor [/other@laptop]", since: "t", updated_at: "t" }],
    intents: [{ resource: "inbox/s1", intent: "hi", session_id: "user" }],
  });
  assert.equal(c.isDirty(), false, "nothing new to send");
  const [, active] = call(c, "GET /coordination/active");
  assert.deepEqual(active.claims.map((x) => x.resource), ["r/a.js", "r/b.js"]);
  assert.equal(active.intents[0].intent, "hi");
  // Another machine's file is advisory: granted here, with who else has it.
  const [, b] = call(c, "POST /coordination/claim", { resource: "r/b.js", session_id: "s1" });
  assert.equal(b.granted, true);
  assert.deepEqual(b.elsewhere, [{ holder_session: "codex:9", resource: "r/b.js", intent: "refactor [/other@laptop]", machine: "m2" }]);
});

test("sync preserves a helper's parent session", () => {
  const c = createCoordinator();
  call(c, "POST /coordination/claim", { resource: "agents/helper", session_id: "helper", parent_session: "parent", status: { state: "working", parent_session: "parent" } });
  assert.equal(c.syncPayload("m1").payload.leases[0].parent_session, "parent");
  assert.equal(call(c, "GET /coordination/active")[1].claims[0].parent_session, "parent");
});

test("sync announces every project repo used by active leases, history and events", () => {
  const c = createCoordinator();
  call(c, "POST /coordination/claim", { resource: "memro/a.js", session_id: "s1", repo_id: "repo-a" });
  call(c, "POST /coordination/events", { events: [{ session: "s1", outcome: "warn", repo_id: "repo-b" }] });
  assert.deepEqual(c.syncPayload("machine").payload.project_ids.sort(), ["repo-a", "repo-b"]);
});

test("with share_intents off, only the checkout tag leaves the machine", () => {
  const c = createCoordinator({ shareIntents: false });
  call(c, "POST /coordination/claim", { resource: "r/a.js", session_id: "s1", intent: "fixing the secret launch bug [/w@mac]" });
  assert.equal(c.syncPayload("m").payload.leases[0].intent, "[/w@mac]");
});

test("with share_intents off, synced agent status contains only lifecycle fields", () => {
  const c = createCoordinator({ shareIntents: false });
  call(c, "POST /coordination/claim", { resource: "agents/codex:s", session_id: "codex:s", intent: "working · private-repo — private task [C:/secret]",
    parent_session: "parent", status: { v: 1, state: "working", state_since: "2026-12-07T10:00:00Z", parent_session: "parent", task: "private task", repo: "private-repo", workspace: { kind: "terminal", id: "C:/secret", verified: false }, changed_files: [{ path: "repo/secret.go", lines: ["1-2"] }] } });
  const status = c.syncPayload("m").payload.leases[0].status;
  assert.deepEqual(Object.keys(status).sort(), ["hook", "machine", "parent_session", "platform", "state", "state_since", "tool", "v"]);
  assert.equal(JSON.stringify(status).includes("private"), false);
});

test("adaptive sync follows same-repo peers, tolerates flaps, then returns to batch after five quiet minutes", () => {
  let now = 10_000;
  const mode = createSyncModeController({ now: () => now });
  const own = [{ repo_id: "repo-A" }];
  assert.equal(mode.mode(), "batch");
  assert.equal(mode.observe([{ machine: "m2", repo_id: "repo-B" }], own, "m1"), "batch", "different repo does not accelerate");
  assert.equal(mode.observe([{ machine: "m2", repo_id: "repo-A" }], own, "m1"), "fast");
  now += 4 * 60_000;
  assert.equal(mode.observe([], own, "m1"), "fast", "a peer flap does not drop fast mode early");
  now += 61_000;
  assert.equal(mode.mode(), "batch", "five minutes without a peer returns to batch");
  assert.equal(mode.observe([{ machine: "m1", repo_id: "repo-A" }], own, "m1"), "batch", "self is ignored");
});

test("offline events remain queued and dirty until a successful sync acknowledges them", () => {
  const c = createCoordinator();
  call(c, "POST /coordination/events", { events: [{ session: "s1", outcome: "warn", resource: "repo/a" }] });
  const pending = c.syncPayload("m1");
  assert.equal(pending.payload.events.length, 1);
  assert.equal(c.isDirty(), true);
  // No done() while offline means the durable queue still includes the event.
  assert.equal(c.snapshot().events.length, 1);
  pending.done({ presence: [], intents: [] });
  assert.equal(c.snapshot().events.length, 0);
});

test("the server needs the local token, and syncs to the cloud", async () => {
  const sent = [];
  const fakeCloud = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    return { ok: true, json: async () => ({ presence: [], intents: [] }) };
  };
  const s = await serve({ port: 0, cloud: { api: "https://api.test", apiKey: "memro_sk_test" }, fetchImpl: fakeCloud });
  try {
    assert.equal(readLocal().port, s.port);
    assert.equal(readLocal().token, s.token);
    const base = `http://127.0.0.1:${s.port}`;
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const noToken = await fetch(`${base}/coordination/active`);
    assert.equal(noToken.status, 401);
    const res = await fetch(`${base}/coordination/claim`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resource: "r/a.js", session_id: "s1" }),
    });
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal((await res.json()).granted, true);
    await s.tick(true);
    for (let i = 0; i < 20 && !sent.some((entry) => entry.body.leases.some((lease) => lease.resource === "r/a.js")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const last = sent.at(-1);
    assert.equal(last.url, "https://api.test/coordination/sync");
    assert.equal(last.auth, "Bearer memro_sk_test");
    assert.deepEqual(last.body.leases.map((l) => l.resource), ["r/a.js"]);
  } finally {
    s.close();
  }
});

test("offline sync backs off without dropping the queued local claims", async () => {
  const attempts = [];
  let online = false;
  const s = await serve({ port: 0, cloud: { api: "https://api.test", apiKey: "memro_sk_test" }, fetchImpl: async (_url, init) => {
    const payload = JSON.parse(init.body);
    attempts.push(payload);
    return online ? { ok: true, json: async () => ({ presence: [], intents: [] }) } : { ok: false, status: 503 };
  } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 30)); // initial sync attempt
    call(s.coordinator, "POST /coordination/claim", { resource: "repo/offline.js", repo_id: "repo-id", session_id: "s1" });
    await s.tick(true);
    const failureCount = attempts.length;
    assert.ok(failureCount >= 1);
    online = true;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await s.tick(true);
    for (let i = 0; i < 20 && !attempts.some((payload) => payload.leases.some((lease) => lease.resource === "repo/offline.js")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const reconnected = attempts.find((payload) => payload.leases.some((lease) => lease.resource === "repo/offline.js"));
    assert.ok(reconnected, "the queued claim is sent after reconnect");
    assert.equal(reconnected.reconnected, true, "the API can distinguish reconnect reconciliation from live overlap");
  } finally {
    s.close();
  }
});

test("a 4xx sync retries once without events, drops the rejected batch, and reports why", async () => {
  const attempts = [];
  const rejected = [];
  const s = await serve({
    port: 0,
    cloud: { api: "https://api.test", apiKey: "memro_sk_test" },
    onSyncReject: (message) => rejected.push(message),
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      attempts.push(payload);
      return payload.events.length
        ? { ok: false, status: 400 }
        : { ok: true, status: 200, json: async () => ({ presence: [], intents: [] }) };
    },
  });
  try {
    call(s.coordinator, "POST /coordination/claim", { resource: "repo/visible.js", session_id: "s1" });
    call(s.coordinator, "POST /coordination/events", { events: [{ outcome: "future-event", detail: "private event text" }] });
    await s.tick(true);
    for (let i = 0; i < 20 && !attempts.some((payload) => payload.events.length); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const withEvents = attempts.findIndex((payload) => payload.events.length > 0);
    assert.ok(withEvents >= 0, "the first request sends its queued event");
    for (let i = 0; i < 80 && !attempts.slice(withEvents + 1).some((payload) => payload.events.length === 0); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const retry = attempts.slice(withEvents + 1).find((payload) => payload.events.length === 0);
    assert.ok(retry, `retry without events missing: events=${JSON.stringify(attempts.map((payload) => payload.events.length))}, rejections=${JSON.stringify(rejected)}`);
    assert.ok(retry.leases.some((lease) => lease.resource === "repo/visible.js"), "claims remain in the retry");
    assert.equal(s.coordinator.snapshot().events.length, 0, "the rejected event batch is not retried later");
    assert.deepEqual(rejected, ["sync HTTP 400 rejected its event batch; retrying once without events"]);
    const status = await fetch(`http://127.0.0.1:${s.port}/coordination/status`, { headers: { Authorization: `Bearer ${s.token}` } }).then((r) => r.json());
    assert.equal(status.last_sync.status, 200);
    assert.match(status.last_sync.reason, /HTTP 400; retry without events succeeded/);
    assert.doesNotMatch(status.last_sync.reason, /private event text/);
  } finally {
    s.close();
  }
});

test("discarding a rejected sync batch keeps events queued after the request began", () => {
  const c = createCoordinator();
  call(c, "POST /coordination/events", { events: [{ outcome: "warn", detail: "old" }] });
  const batch = c.syncPayload("machine");
  call(c, "POST /coordination/events", { events: [{ outcome: "warn", detail: "new" }] });
  batch.discardEvents();
  assert.deepEqual(c.snapshot().events.map((event) => event.detail), ["new"]);
});

test("claims survive a restart of the coordinator", async () => {
  const claim = (s, session) => fetch(`http://127.0.0.1:${s.port}/coordination/claim`, {
    method: "POST", headers: { Authorization: `Bearer ${s.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ resource: "r/keep.js", session_id: session }),
  }).then((r) => r.json());
  const first = await serve({ port: 0, cloud: null });
  try {
    assert.equal((await claim(first, "s1")).granted, true);
  } finally {
    first.close(); // saves on close, as on SIGTERM
  }
  const synced = [];
  const second = await serve({ port: 0, cloud: { api: "https://api.test", apiKey: "memro_sk_test" }, fetchImpl: async (_url, init) => {
    synced.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ presence: [], intents: [] }) };
  } });
  try {
    const r = await claim(second, "s2");
    assert.equal(r.granted, false, "s1 still holds the file after the restart");
    assert.equal(r.holder_session, "s1");
    for (let i = 0; i < 20 && !synced.length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(synced[0]?.reconnected, true, "a restart with restored claims is reported as a reconnect");
  } finally {
    second.close();
    fs.rmSync(path.join(HOME, ".memro", "local-state.json"), { force: true });
  }
});

test("on start, this machine's claims made through the cloud are taken over and released there", async () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  const released = [];
  const status = { v: 1, state: "working", task: "Check the board", results: { prs: ["https://github.com/test/repo/pull/1"] } };
  const cloud = async (url, init = {}) => {
    if (url.endsWith("/coordination/active")) {
      return { ok: true, json: async () => ({ claims: [
        { lease_id: "agent-id", resource: "agents/codex:win", session_id: "codex:win", reason: "working [C:/work@this-host]", status, repo_id: "repo1", expires_at: later },
        { lease_id: "file-id", resource: "r/mine.js", session_id: "claude-code:aa", reason: "Claude Code editing mine.js [/w@this-host]", expires_at: later },
        { resource: "r/theirs.js", session_id: "codex:bb", reason: "editing [/w@other-host]", expires_at: later },
        { resource: "r/synced.js", session_id: "x", reason: "editing [/w@this-host]", expires_at: later, machine: "m9" },
      ] }) };
    }
    released.push(JSON.parse(init.body).lease_id);
    return { ok: true, json: async () => ({}) };
  };
  const c = createCoordinator();
  assert.equal(await adoptCloudClaims({ api: "https://api.test", apiKey: "k" }, c, cloud, "this-host", () => true), 2);
  assert.deepEqual(released, ["agent-id", "file-id"]);
  const agent = c.syncPayload("this-host").payload.leases.find((p) => p.session === "codex:win");
  assert.deepEqual(agent.status, status);
  assert.equal(agent.repo_id, "repo1");
  const [, other] = c.routes["POST /coordination/claim"]({ resource: "r/mine.js", session_id: "codex:zz" });
  assert.equal(other.granted, false, "the adopted claim now blocks locally");
  // A claim already held locally isn't overwritten by a cloud copy.
  assert.equal(c.adopt({ resource: "r/mine.js", session: "claude-code:other", expires: Date.now() + 60_000 }), false);
});

// Windows needs admin rights for symlinks, and its paths don't go through /tmp-style links.
test("the coordinator starts through a symlink and exits at test teardown", { skip: process.platform === "win32" }, async (t) => {
  const link = path.join(HOME, "linked-local.mjs");
  fs.symlinkSync(fileURLToPath(new URL("../src/local.js", import.meta.url)), link);
  const { spawn } = await import("../src/child.js");
  let child;
  await t.test("the test owns its listening coordinator", async (sub) => {
    const port = 47000 + Math.floor(Math.random() * 900);
    child = trackCoordinator(sub, spawn(process.execPath, [link], {
      env: { ...process.env, MEMRO_LOCAL_PORT: String(port) }, stdio: "ignore",
    }));
    while (readLocal().pid !== child.pid) {
      sub.signal.throwIfAborted();
      assert.equal(child.exitCode, null, "coordinator exited before publishing its own PID");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(readLocal().port, port);
    assert.ok((await fetch(`http://127.0.0.1:${port}/health`)).ok);
  });
  assert.ok(child.exitCode !== null || child.signalCode !== null, "teardown waited for the child's exit");
});

test("the coordinator says which session changed, skips events, and notices other machines' agents", () => {
  const seen = [];
  const c = createCoordinator({ onChange: (session) => seen.push(session) });
  call(c, "POST /coordination/claim", { resource: "repo/a.js", session_id: "s1", intent: "edit" });
  call(c, "POST /coordination/events", { events: [{ outcome: "wait" }] });
  assert.deepEqual(seen, ["s1", null], "a claim names its session; an event isn't a conflict change");
  const teammate = { resource: "agents/codex:asha", session: "codex:asha", status: { state: "working", changed_files: [{ path: "repo/a.js", lines: ["1-2"] }] } };
  c.syncPayload("m1").done({ presence: [teammate] });
  c.syncPayload("m1").done({ presence: [teammate] });
  assert.deepEqual(seen, ["s1", null, undefined], "a new remote agent status rescans everyone once");
  c.syncPayload("m1").done({ presence: [{ ...teammate, status: { ...teammate.status, changed_files: [{ path: "repo/b.js", lines: ["1-1"] }] } }] });
  assert.equal(seen.length, 4, "a remote agent's new files rescan again");
});

test("new inbox messages wake only idle verified sessions once", () => {
  const idle = { session_id: "codex:idle", state: "idle", workspace: { verified: true, kind: "herdr", id: "pane-a" } };
  const working = { session_id: "codex:working", state: "working", workspace: { verified: true, kind: "herdr", id: "pane-b" } };
  const unverified = { session_id: "codex:unverified", state: "idle", workspace: { verified: false, kind: "herdr", id: "pane-c" } };
  const delivered = [];
  const seen = new Map([[idle.session_id, new Set()]]);
  const c = createCoordinator({ onMessages: (intents) => {
    delivered.push(...messageWakeTargets(intents, [idle, working, unverified], seen));
    for (const item of intents) if (item.resource === `inbox/${idle.session_id}`) seen.get(idle.session_id).add(item.id);
  } });
  const messages = [
    { id: "m1", resource: "inbox/codex:idle" },
    { id: "m2", resource: "inbox/codex:working" },
    { id: "m3", resource: "inbox/codex:unverified" },
    { id: "m4", resource: "inbox/codex:idle" },
  ];
  c.syncPayload("machine").done({ intents: messages });
  c.syncPayload("machine").done({ intents: messages });
  assert.deepEqual(delivered, [idle], "working and unverified sessions stay untouched, and duplicate/seen messages wake once");
});

test("message wake worker revalidates identity, generation and idle state before sending", async () => {
  const run = { session_id: "codex:idle", run_id: "run-1", generation: "run-1", state: "idle", workspace: { verified: true, kind: "herdr", id: "pane-a" } };
  const intents = [{ id: "m1", resource: "inbox/codex:idle" }];
  let deliveries = 0;
  const stale = { ...run, state: "working" };
  assert.deepEqual(await messageWakeOutcomes(intents, [run], () => { deliveries++; return { status: "applied" }; }, async () => stale),
    [{ id: "m1", status: "not-issued" }]);
  assert.equal(deliveries, 0, "a run that stopped being idle is not sent a wake");
  assert.deepEqual(await messageWakeOutcomes(intents, [run], () => null), [{ id: "m1", status: "not-issued" }]);
  assert.deepEqual(await messageWakeOutcomes(intents, [run], () => ({ status: "applied" })), [{ id: "m1", status: "applied" }]);
});

test("serve does not wake a message twice across repeated syncs after settled or unknown outcomes", async () => {
  const cases = [
    { name: "settled", ids: ["m-applied", "m-failed", "m-unknown"], result: (intents) => intents.map((item, i) => ({ id: item.id, status: ["applied", "failed", "unknown"][i] })) },
    { name: "worker-crash", ids: ["m-crash"], result: () => null },
  ];
  for (const scenario of cases) {
    const intents = scenario.ids.map((id, index) => ({ id, resource: `inbox/codex:${scenario.name}-${index}` }));
    let workerCalls = 0;
    let syncCalls = 0;
    const s = await serve({
      port: 0,
      cloud: { api: "https://api.test", apiKey: "memro_sk_test" },
      fetchImpl: async () => {
        syncCalls++;
        return { ok: true, json: async () => ({ presence: [], intents }) };
      },
      startMessageWakeWorker: async ({ intents: batch }) => {
        workerCalls++;
        return scenario.result(batch);
      },
    });
    try {
      for (let i = 0; i < scenario.ids.length; i++) {
        const session = `codex:${scenario.name}-${i}`;
        call(s.coordinator, "POST /coordination/claim", {
          resource: `agents/${session}`, session_id: session, intent: "idle",
          status: { state: "idle", workspace: { verified: true, kind: "herdr", id: `pane-${i}` } },
        });
      }
      await s.tick(true);
      for (let i = 0; i < 80 && workerCalls === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(workerCalls, 1, "the initial sync starts one worker batch");
      for (let i = 0; i < 3; i++) {
        await s.tick(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(syncCalls >= 2, "the same inbox intents were returned by repeated syncs");
      assert.equal(workerCalls, 1, "applied, failed and unknown outcomes are not re-delivered");
    } finally { s.close(); }
  }
});

test("stream reconnect backoff doubles to 30 seconds", () => {
  const delays = [nextStreamRetry(500), nextStreamRetry(1000), nextStreamRetry(2000)];
  assert.deepEqual(delays, [1000, 2000, 4000]);
  assert.equal(nextStreamRetry(15_000), 30_000);
  assert.equal(nextStreamRetry(30_000), 30_000);
  const backoff = createStreamRetryBackoff();
  assert.deepEqual([backoff.failed(), backoff.failed(), backoff.failed()], [500, 1000, 2000]);
  backoff.connected();
  assert.equal(backoff.failed(), 500, "a successful response resets the refused-stream backoff");
});

test("offline memory keeps this project's and global facts, never another project's", async (ctx) => {
  const { createLocalMemory } = await import("../src/local.js");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "memro-localmem-")), "local-memory.json");
  let t = Date.parse("2026-12-25T10:00:00Z");
  const mem = createLocalMemory({ file, now: () => (t += 1000) });
  mem.remember({ content: "bad session", session_id: "-".repeat(36), project_id: "bad" });
  assert.equal(mem.search({ query: "bad", project_id: "bad" })[1].results[0].session_id, undefined);
  mem.remember({ content: "deploys go out on Tuesdays", project_id: "shop" });
  mem.remember({ content: "deploys need a second reviewer", project_id: "bank" });
  mem.remember({ content: "prefer small deploys", project_id: "" });
  assert.equal(mem.remember({ content: "  " })[0], 400);
  const [, { results }] = mem.search({ query: "deploys tuesdays", project_id: "shop" });
  assert.deepEqual(results.map((m) => m.content), ["deploys go out on Tuesdays", "prefer small deploys"]);
  assert.equal(results[0].similarity, 1);
  // It survives a restart.
  mem.close();
  const reopened = createLocalMemory({ file });
  ctx.after(() => { reopened.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
  const [, again] = reopened.search({ query: "reviewer", project_id: "bank" });
  assert.equal(again.results[0].content, "deploys need a second reviewer");
});

test("offline memory never drops anything, however many there are", async (ctx) => {
  const { createLocalMemory } = await import("../src/local.js");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "memro-localmem-")), "local-memory.json");
  const many = Array.from({ length: 6000 }, (_, i) => ({ id: `m${i}`, content: `fact number${i}`, memory_type: "semantic", project_id: "", created_at: "2026-12-25T10:00:00Z" }));
  fs.writeFileSync(file, JSON.stringify(many));
  const mem = createLocalMemory({ file });
  const [, saved] = mem.remember({ content: "the newest one" });
  assert.equal(saved.stored, 6001);
  assert.equal(mem.search({ query: "number0" })[1].results[0].id, "m0", "the oldest is still there");
  mem.close();
  const reopened = createLocalMemory({ file });
  ctx.after(() => { reopened.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
  assert.equal(reopened.search({ query: "newest" })[1].results[0].content, "the newest one", "and the newest survives a restart");
  assert.equal(reopened.search({ query: "number5999" })[1].results[0].id, "m5999");
  assert.equal(fs.existsSync(file + ".tmp"), false);
});

test("an unreadable legacy history blocks startup and stays in place for recovery", async (ctx) => {
  const { createLocalMemory } = await import("../src/local.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-localmem-"));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "local-memory.json");
  const raw = '[{"id":"a","content":"half writ';
  fs.writeFileSync(file, raw);
  assert.throws(() => createLocalMemory({ file }), /Invalid memory history/);
  assert.equal(fs.readFileSync(file, "utf8"), raw);
  assert.equal(fs.existsSync(file + ".migrated"), false);
});

test("cloud adoption retains the remote copy until a checkpoint succeeds", async () => {
  const released = [];
  const row = { resource: "repo/shared", lease_id: "old", session_id: "worker", reason: "edit [repo@host]",
    expires_at: new Date(Date.now() + 60000).toISOString() };
  const cloud = async (url, init) => {
    if (url.endsWith("/active")) return { ok: true, json: async () => ({ claims: [row] }) };
    released.push(JSON.parse(init.body));
    return { ok: true };
  };
  const adopt = save => adoptCloudClaims({ api: "https://api.test", apiKey: "fixture" }, createCoordinator(), cloud, "host", save);
  await adopt(() => false);
  assert.deepEqual(released, []);
  await adopt(() => true);
  assert.equal(released.length, 1);
  assert.equal(released[0].lease_id, "old");
  assert.equal(released[0].resource, undefined);
  delete row.lease_id;
  await adopt(() => true);
  assert.equal(released.length, 1);
});

test("offline saves preserve 10,000 Unicode characters and reject overflow before writing", async (t) => {
  const { createLocalMemory } = await import("../src/local.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-save-limit-"));
  const file = path.join(dir, "local-memory.json");
  let mem = createLocalMemory({ file });
  t.after(() => { mem.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const content = "boundary " + "x".repeat(9990) + "🧭";
  assert.equal(mem.remember({ content })[0], 200);
  const [status, error] = mem.remember({ content: content + "!" });
  assert.equal(status, 400);
  assert.match(error.message, /10,000/);
  mem.close();
  mem = createLocalMemory({ file });
  const [, { results }] = mem.search({ query: "boundary" });
  assert.equal(results.length, 1);
  assert.equal(results[0].content.length, content.length);
  assert.equal(results[0].content, content);
});

test("an idle machine shares one push stream across projects and drains wakes during a worker (#510)", async () => {
  const streams = [], batches = [];
  const projects = Array.from({ length: 101 }, (_, n) => n.toString(16).padStart(64, "0"));
  let syncs = 0;
  let intents = [];
  let finish;
  const blocked = new Promise(resolve => { finish = resolve; });
  const s = await serve({
    port: 0, cloud: { api: "https://api.test", apiKey: "fixture" },
    fetchImpl: async (url, options) => {
      if (!url.includes("/machines/stream")) {
        syncs++;
        return { ok: true, json: async () => ({ intents, project_repo_ids: projects, presence: [] }) };
      }
      return new Response(new ReadableStream({ start(controller) {
        streams.push({ url: new URL(url), controller });
        options.signal.addEventListener("abort", () => controller.close());
      } }));
    },
    startMessageWakeWorker: async ({ intents: batch }) => {
      batches.push(batch.map(item => item.id));
      if (batches.length === 1) await blocked;
      return batch.map(item => ({ id: item.id, status: "applied" }));
    },
  });
  try {
    const session = "codex:push510";
    call(s.coordinator, "POST /coordination/claim", { resource: "agents/" + session, session_id: session, intent: "idle",
      status: { state: "idle", workspace: { verified: true, kind: "herdr", id: "pane" } } });
    await s.tick(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(streams.length, 1, "no shared-repo peer is needed to receive an inbox message");
    const initial = syncs;
    streams[0].controller.enqueue(new TextEncoder().encode('id: 0\nevent: coordination\ndata: {"kind":"presence"}\n\n'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(syncs, initial, "presence echoes must not bypass batch throttling");
    assert.deepEqual(streams[0].url.searchParams.getAll("repo_ids"), projects.slice(0, 100));
    const push = async id => {
      intents = [...intents, { id, resource: "inbox/" + session }];
      streams[0].controller.enqueue(new TextEncoder().encode(`id: ${id}\nevent: coordination\ndata: {}\n\n`));
      await new Promise(resolve => setImmediate(resolve));
    };
    await push("1");
    await push("2");
    assert.deepEqual(batches, [["1"]]);
    finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(batches, [["1"], ["2"]], "second notification does not wait for polling");
    assert.equal(streams.length, 1);
  } finally { finish(); s.close(); }
});

test("a burst reuses the wake process and rechecks the lease for each delivery (#510)", async (t) => {
  const { createMessageWakeWorker } = await import("../src/message-wake.js");
  const { spawn } = await import("../src/child.js");
  const { createServer } = await import("node:http");
  const workspace = { kind: "t3", id: "fixture", verified: true };
  const runs = [{ session_id: "codex:fixture", run_id: "lease", generation: "lease", state: "idle", workspace }];
  let starts = 0, lookups = 0, state = "idle";
  const server = createServer((req, res) => {
    if (req.url !== "/coordination/active" || req.headers.authorization !== "Bearer test") return res.writeHead(403).end();
    lookups++;
    res.end(JSON.stringify({ claims: [{ resource: "agents/codex:fixture", agent: "local", session_id: "codex:fixture",
      lease_id: "lease", status: { state, workspace } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const local = { url: "http://127.0.0.1:" + server.address().port, token: "test" };
  // Isolate the terminal adapter in the subprocess on every platform.
  const bin = fs.mkdtempSync(path.join(HOME, "fixture-"));
  // Run Node as the isolated t3 executable. Its first argument ("thread")
  // names this fixture script, so no installed terminal can receive a wake.
  const terminal = path.join(bin, process.platform === "win32" ? "t3.exe" : "t3");
  try { fs.symlinkSync(process.execPath, terminal, "file"); }
  catch { fs.copyFileSync(process.execPath, terminal); }
  fs.writeFileSync(path.join(bin, "thread"), 'if (process.argv[2] !== "send" || process.argv[3] !== "fixture") process.exit(1);');
  const worker = createMessageWakeWorker((node, args, opts) => {
    starts++;
    return spawn(node, args, { ...opts, cwd: bin, env: { PATH: bin, PATHEXT: ".EXE", HOME, USERPROFILE: HOME } });
  });
  t.after(() => worker.close());
  const deliver = id => worker({ intents: [{ id, resource: "inbox/codex:fixture" }], runs, local });
  assert.deepEqual(await deliver("one"), [{ id: "one", status: "applied" }]);
  state = "working";
  assert.deepEqual(await deliver("two"), [{ id: "two", status: "not-issued" }]);
  assert.equal(lookups, 2);
  assert.equal(starts, 1);
});
