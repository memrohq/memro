// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { coordinatorHome } from "../test-support/coordinator.js";

coordinatorHome(test, "memro-e2e-ready-");
const { coordinatorReady } = await import("../e2e/coordinator-ready.mjs");
const { serve, readLocal } = await import("../src/local.js");

test("startup tolerates unpublished settings and a refused connection before the real health response", async t => {
  const local = await serve({ port: 0, cloud: null });
  t.after(() => local.close());
  let reads = 0, probes = 0;
  await coordinatorReady("B", () => {
    if (++reads === 1) throw new SyntaxError("partial local.json");
    return reads === 2 ? { port: local.port } : readLocal();
  }, { probe: async (url, init) => {
    assert.equal(init.headers, undefined);
    assert.ok(!url.includes(local.token));
    if (++probes === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    return fetch(url, init);
  } });
  assert.equal(probes, 2);
});

test("a missing coordinator fails within the startup budget and identifies the machine", async () => {
  await assert.rejects(coordinatorReady("B", () => ({}), { timeout: 50 }), /B coordinator was not ready within 50 ms/);
});

test("bad coordinator responses and unrelated errors are never treated as startup delays", async () => {
  const settings = () => ({ port: 12345, token: "fixture", pid: process.pid });
  for (const [probe, expected] of [
    [async () => new Response("", { status: 403 }), /HTTP 403/],
    [async () => Response.json({ ok: true, proof: "wrong" }), /did not match/],
    [async () => Response.json({ ok: true }), /did not match/],
    [async () => { throw new Error("unexpected"); }, /unexpected/],
  ]) await assert.rejects(coordinatorReady("C", settings, { probe }), expected);
});
