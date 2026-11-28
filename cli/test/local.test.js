import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate HOME so tests never touch the real ~/.memro.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-local-test-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const { createCoordinator, normalize, overlaps, serve, readLocal } = await import("../src/local.js");

const call = (c, route, body = {}) => c.routes[route](body);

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

test("with share_intents off, only the checkout tag leaves the machine", () => {
  const c = createCoordinator({ shareIntents: false });
  call(c, "POST /coordination/claim", { resource: "r/a.js", session_id: "s1", intent: "fixing the secret launch bug [/w@mac]" });
  assert.equal(c.syncPayload("m").payload.leases[0].intent, "[/w@mac]");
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
    assert.equal((await res.json()).granted, true);
    await s.tick();
    const last = sent.at(-1);
    assert.equal(last.url, "https://api.test/coordination/sync");
    assert.equal(last.auth, "Bearer memro_sk_test");
    assert.deepEqual(last.body.leases.map((l) => l.resource), ["r/a.js"]);
  } finally {
    s.close();
  }
});
