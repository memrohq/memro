// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.mjs";

test("piped standalone board shows one live snapshot without Node or inbox text", async t => {
  const { run, start, request, cfg } = fixture(t);
  run(["--init"]);
  await start();
  const hold = await request("claim", { resource: "shop/checkout.ts", session_id: "bob" });
  await request("claim", { resource: "agents/bob", session_id: "bob",
    status: { v: 1, state: "working", task: "update totals", branch: "tax" } });
  await request("intent", { resource: "inbox/bob", session_id: "other", intent: "private" });
  const view = run(["board"]);
  assert.match(view, /bob.*working.*tax/);
  assert.match(view, /update totals/);
  assert.ok(view.includes(cfg().machine_id));
  assert.ok(view.includes("expires "+hold.expires_at));
  assert.match(view, /bob holds shop\/checkout\.ts/);
  assert.doesNotMatch(view, /private|\x1b/);
  for (const path of ["a", "b", "c"]) await request("claim", { resource: "shop/" + path, session_id: "bob" });
  assert.match(run(["board"]), /bob holds 3 files: .* \+1 more/);
  const full = run(["board", "--full"]);
  for (const file of ["checkout.ts", "a", "b", "c"]) assert.ok(full.includes("bob holds shop/" + file + " "));
  assert.doesNotMatch(full, /private|\x1b/);
  await request("release", { lease_id: hold.lease_id, status: "abandoned" });
  assert.doesNotMatch(run(["board"]), /checkout/);
});
