// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "../src/child.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBlood } from "../test-support/blood.js";
import { createCoordinator } from "../src/local.js";

const resource = "fixture/invoice.js";
const owner = { resource, session_id: "A", ttl_seconds: 300, hook_probe: true };
const peer = { ...owner, session_id: "B" };
const summary = "Amounts are in cents.";

function fixture(t, held) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-durability-"));
  const stops = [];
  t.after(async () => {
    await Promise.all(stops.map(stop => stop()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  const dir = path.join(home, ".memro");
  fs.mkdirSync(dir);
  // Start release and handoff from a known durable lease. No timer sleeps.
  if (held) {
    const seed = createCoordinator();
    seed.routes["POST /coordination/claim"](owner);
    fs.writeFileSync(path.join(dir, "local-state.json"), JSON.stringify(seed.snapshot()));
  }
  return { home, stops };
}

async function startNode({ home, stops }, failSync) {
  const script = `
    import { serve } from ${JSON.stringify(new URL("../src/local.js", import.meta.url).href)};
    const { port, token } = await serve({ port: 0, cloud: null });
    if (${failSync}) {
      const { default: fs } = await import("node:fs");
      fs.fsyncSync = () => { throw Error("simulated disk error"); };
    }
    process.send({ port, token });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: home, stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      MEMRO_HOME: home, MEMRO_KEYCHAIN: "off" },
  });
  const exit = once(child, "exit");
  const crash = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  };
  stops.push(crash);
  const [{ port, token }] = await Promise.race([once(child, "message"), exit.then(() => { throw Error("Coordinator exited before ready"); })]);
  return { port, token, crash };
}

for (const engine of ["Node", ...(process.env.MEMRO_BLOOD_TEST_BINARY ? ["Blood"] : [])]) {
  const start = async (state, failSync = false) => {
    const { port, token, crash } = engine === "Blood" ? await startBlood(state.home, failSync, state.stops, state.settings) : await startNode(state, failSync);
    const post = async (action, body, expected = 200) => {
      const res = await fetch("http://127.0.0.1:" + port + "/coordination/" + action, {
        method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
      });
      assert.equal(res.status, expected);
      if (res.headers.get("content-type")?.startsWith("text/plain")) return { message: await res.text() };
      return res.json();
    };
    const active = async () => {
      const res = await fetch("http://127.0.0.1:" + port + "/coordination/active", {
        headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(10000),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    return { post, active, crash };
  };

  test(engine + " a receipt consumes only the offered handoff across crashes", async t => {
    const state = fixture(t, false);
    const a = await start(state);
    await a.post("handoff", { ...owner, summary: "one" });
    await a.post("handoff", { ...owner, summary: "two" });
    await a.crash();
    const b = await start(state);
    const offer = await b.post("claim", peer);
    assert.equal(offer.handoff_summary, "one");
    assert.ok(offer.handoff_id);
    const receipt = { ...peer, lease_id: offer.lease_id, handoff_ack: offer.handoff_id, status: "completed" };
    await b.post("release", { ...receipt, status: "abandoned" });
    const next = await b.post("claim", peer);
    assert.equal(next.handoff_id, offer.handoff_id);
    await b.post("release", receipt, 404);
    await b.post("handoff", { ...receipt, lease_id: next.lease_id, handoff_ack: "wrong" }, 409);
    assert.equal((await b.post("claim", owner)).granted, false);
    await b.crash();
    const c = await start(state);
    await c.post("release", { ...receipt, lease_id: next.lease_id });
    await c.crash();
    const d = await start(state);
    assert.equal((await d.post("claim", peer)).handoff_summary, "two");
  });

  test(engine + " configured cleanup is recorded locally and survives a crash", async t => {
    const state = fixture(t, false);
    const file = name => path.join(state.home, ".memro", name);
    state.settings = { handoff_retention_days: 2 };
    fs.writeFileSync(file("local.json"), JSON.stringify(state.settings));
    fs.writeFileSync(file("local-state.json"), JSON.stringify({ handoffs: [
      ["other", { from: "A", summary: "old", id: "expired", created: Date.now() - 3 * 86400000 }],
      [resource, { from: "A", summary: "legacy" }],
    ] }));
    const a = await start(state);
    const event = (await a.active()).handoff_cleanup;
    assert.equal(event.count, 1);
    assert.equal(event.days, 2);
    await a.crash();
    const b = await start(state);
    assert.deepEqual((await b.active()).handoff_cleanup, event);
    assert.equal((await b.post("claim", peer)).handoff_summary, "legacy");
    assert.equal((await b.post("claim", { ...peer, resource: "other" })).handoff_summary, undefined);
  });

  for (const action of ["claim", "release", "handoff"]) {
    test(engine + " offline " + action + " survives SIGKILL immediately after its acknowledgment", async t => {
      const state = fixture(t, action !== "claim");
      const first = await start(state);
      const ack = await first.post(action, action === "handoff" ? { ...owner, summary } : owner);
      await first.crash();
      assert.equal(ack[{ claim: "granted", release: "released", handoff: "handed_off" }[action]], true);
      const second = await start(state);
      const next = await second.post("claim", peer);
      if (action === "claim") {
        assert.equal(next.granted, false);
        assert.equal(next.holder_session, "A");
        assert.equal((await second.post("claim", owner)).lease_id, ack.lease_id);
      } else {
        assert.equal(next.granted, true);
        if (action === "handoff") {
          assert.equal(next.handoff_summary, summary);
          assert.equal(next.handoff_from, "A");
        }
      }
      await second.crash();
    });
  }

  test(engine + " renewals persist even without an intent change or a scheduled save", async t => {
    const state = fixture(t, true);
    const server = await start(state);
    const ack = await server.post("claim", { ...owner, ttl_seconds: 1800 });
    await server.crash();
    const saved = JSON.parse(fs.readFileSync(path.join(state.home, ".memro", "local-state.json"), "utf8"));
    assert.equal(saved.leases[0].id, ack.lease_id);
    assert.equal(saved.leases[0].expires, Date.parse(ack.expires_at));
  });

  test(engine + " a durable save failure cannot confirm a grant, release or handoff, but a denial needs no write", async t => {
    const state = fixture(t, true);
    const server = await start(state, true);
    assert.equal((await server.post("claim", peer)).granted, false);
    for (const action of ["claim", "handoff", "release"]) {
      const args = action === "claim" ? { ...owner, resource: "fixture/new.js" }
        : action === "handoff" ? { ...owner, resource: "fixture/other.js", summary } : owner;
      const failed = await server.post(action, args, 503);
      assert.match(failed.message, /Could not confirm/);
    }
    await server.crash();
    const recovered = await start(state);
    assert.equal((await recovered.post("claim", peer)).granted, false);
    assert.equal((await recovered.post("claim", { ...peer, resource: "fixture/new.js" })).granted, true);
  });
}
