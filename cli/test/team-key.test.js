// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-team-key-"));
process.env.HOME = process.env.USERPROFILE = process.env.MEMRO_HOME = home;
delete process.env.MEMRO_API_KEY;
test.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
const { main } = await import("../src/cli.js");
const { keyScope } = await import("../src/doctor.js");

test("only a personal key with an eligible team suggests reconnecting", () => {
  assert.equal(keyScope({ tenant_id: "old" }).label, "Unknown");
  assert.ok(!keyScope({ key_scope: "personal" }).hint);
  assert.match(keyScope({ key_scope: "personal", team_available: true }).hint, /npx memro-cli connect/);
  assert.equal(keyScope({ key_scope: "team", team_name: "Shop\nTeam" }).label, "Team · Shop Team");
});

for (const command of ["status", "doctor"]) test(command + " distinguishes a team board from a personal key after joining", async t => {
  const output = [];
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  t.mock.method(process.stdout, "write", chunk => { output.push(String(chunk)); return true; });
  let who = { agent_id: "example", key_scope: "personal", team_available: true };
  let lease;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const route = new URL(url).pathname;
    if (route === "/auth/whoami") return Response.json(who);
    if (route === "/coordination/claim") lease = JSON.parse(options.body);
    return Response.json({ granted: true, claims: [lease] });
  });
  const run = async () => {
    output.length = 0;
    await main([command, "--local", "--key", "memro_sk_test"]);
    return output.join("\n");
  };
  const personal = await run();
  assert.match(personal, /Key scope.*Personal/);
  assert.match(personal, /pick your team/);
  who = { agent_id: "example", key_scope: "team", team_name: "Shop" };
  const team = await run();
  assert.match(team, /Key scope.*Team · Shop/);
  assert.doesNotMatch(team, /pick your team/);
});
