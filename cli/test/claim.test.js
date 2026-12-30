// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-claim-test-"));
process.env.HOME = home;
// Outside a checkout the claim payload is independent of Git availability and timing.
const cwd = process.cwd();
process.chdir(home);
test.after(() => {
  process.chdir(cwd);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});
const { main } = await import("../src/cli.js");

/** Run the CLI against a fake API that answers `reply` to the claim route. */
async function cli(args, reply = {}, status = 200) {
  const calls = [];
  const previousFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    calls.push({ route: new URL(url).pathname, body: JSON.parse(init.body || "{}") });
    return new Response(JSON.stringify(reply), { status });
  };
  const out = [];
  const log = console.log;
  console.log = (s) => out.push(s);
  try {
    await main([...args, "--key", "memro_sk_test", "--from", "deploy-bot"]);
  } finally {
    globalThis.fetch = previousFetch;
    console.log = log;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { out: out.join("\n"), calls, code };
}

test("claim sends the mode, the holder and the time, and names who else holds it", async () => {
  const r = await cli(["claim", "deploy/staging", "--shared", "--minutes", "30", "--reason", "smoke tests"],
    { granted: true, holders: [{ session: "codex:1", mode: "shared" }] });
  assert.deepEqual(r.calls[0], { route: "/coordination/claim", body: {
    resource: "deploy/staging", mode: "shared", session_id: "deploy-bot", intent: "smoke tests", ttl_seconds: 1800 } });
  assert.match(r.out, /Claimed deploy\/staging \(shared\) for 30 minutes\. Also holding it: codex:1 \(shared\)/);
});

test("a refused claim exits 2 and says who holds it", async () => {
  const r = await cli(["claim", "db/local@laptop"], { granted: false, holder_session: "claude-code:7", holder_mode: "exclusive", intent: "running migrations" });
  assert.equal(r.calls[0].body.mode, "exclusive");
  assert.equal(r.code, 2);
  assert.match(r.out, /db\/local@laptop is held by claude-code:7 \(exclusive\): running migrations/);
});

test("unclaim releases as the same holder", async () => {
  const r = await cli(["unclaim", "deploy/staging"], { released: true });
  assert.deepEqual(r.calls[0], { route: "/coordination/release", body: { resource: "deploy/staging", session_id: "deploy-bot" } });
  assert.match(r.out, /Released deploy\/staging/);
  assert.match((await cli(["unclaim", "x"], { message: "not found" }, 404)).out, /You don't hold x/);
});

test("claim checks its arguments", async () => {
  await assert.rejects(cli(["claim"]), /Usage: npx memro-cli claim/);
  await assert.rejects(cli(["claim", "x", "--minutes", "500"]), /--minutes must be between 1 and 120/);
});
