// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

const cwd = process.cwd();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-release-test-"));
process.env.HOME = process.env.MEMRO_HOME = home;
process.chdir(home);
test.after(() => {
  process.chdir(cwd);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});
const { main } = await import("../src/cli.js");

/** Run `release …` against a fake Memro API holding `claims`. */
async function release(args, claims) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const route = new URL(url).pathname;
    calls.push({ route, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(route === "/coordination/active" ? { claims } : { released: true }), { status: 200 });
  };
  const out = [];
  const log = console.log;
  console.log = (s) => out.push(s);
  try {
    await main(["release", ...args, "--key", "memro_sk_test", "--local"]);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = log;
  }
  return { out: out.join("\n"), calls };
}

test("release frees every lease on the file, whoever holds it, and nothing else", async () => {
  const { out, calls } = await release(["memro/README.md"], [
    { lease_id: "l1", resource: "memro/README.md", session_id: "claude-code:mactest0" },
    { lease_id: "l2", resource: "memro/cli/src/hook.js", session_id: "claude-code:mactest0" },
    { lease_id: "l3", resource: "agents/claude-code:mactest0", session_id: "claude-code:mactest0" },
  ]);
  assert.deepEqual(calls.filter((c) => c.route === "/coordination/release").map((c) => c.body), [{ lease_id: "l1", status: "abandoned" }]);
  assert.match(out, /Released memro\/README\.md \(held by claude-code:mactest0\)/);
});

test("release says so when nobody holds the file, and refuses status leases", async () => {
  assert.match((await release(["memro/x.js"], [])).out, /Nobody holds memro\/x\.js/);
  await assert.rejects(release(["agents/claude-code:aa"], []), /Usage: npx memro-cli release <file>/);
});
