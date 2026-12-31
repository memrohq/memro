// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "../src/child.js";
import { createCoordinator } from "../src/local.js";

const resource = "demo/src/total.js";
const day = 86400000;

function fixture(initial, handoffRetentionDays) {
  let t = 100 * day;
  let c;
  const load = (data) => { c = createCoordinator({ initial: data, now: () => t, handoffRetentionDays }); };
  load(initial);
  const call = (op, session_id, args = {}, status = 200) => {
    const [code, result] = c.routes["POST /coordination/" + op]({ resource, session_id, ...args });
    assert.equal(code, status, JSON.stringify(result));
    return result;
  };
  return {
    call, active: () => c.routes["GET /coordination/active"]({})[1],
    tick: ms => { t += ms; },
    restart: () => load(JSON.parse(JSON.stringify(c.snapshot()))),
  };
}
const receipt = ({ lease_id, handoff_id }) => ({ lease_id, handoff_ack: handoff_id, status: "completed" });

test("ordered handoffs survive restart and require a receipt for the offered note and live lease", () => {
  const { call, restart } = fixture();
  call("handoff", "A", { summary: "one", resource: "demo/./src/total.js" });
  call("handoff", "A", { summary: "two" });
  restart();
  const first = call("claim", "B");
  assert.equal(first.handoff_summary, "one");
  assert.ok(first.handoff_id);
  assert.equal(call("claim", "B").handoff_id, undefined);
  assert.equal(call("claim", "C").granted, false);
  call("release", "B", { ...receipt(first), status: "abandoned" });
  const again = call("claim", "B");
  assert.equal(again.handoff_id, first.handoff_id);
  call("release", "B", receipt(first), 404);
  call("handoff", "B", { ...receipt(again), handoff_ack: "wrong" }, 409);
  assert.equal(call("claim", "C").granted, false);
  restart();
  call("handoff", "B", { ...receipt(again), summary: "three" });
  restart();
  const next = call("claim", "C");
  assert.equal(next.handoff_summary, "two");
  call("release", "C", receipt(next));
  assert.equal(call("claim", "B").handoff_id, undefined);
  call("release", "B");
  assert.equal(call("claim", "C").handoff_summary, "three");
});

test("at capacity a failed append preserves the lease and a receipt makes room atomically", () => {
  const { call } = fixture();
  for (let i = 0; i < 64; i++) call("handoff", "A", { summary: String(i) });
  const offer = call("claim", "B");
  call("handoff", "B", { summary: "overflow" }, 409);
  assert.equal(call("claim", "C").granted, false);
  call("handoff", "B", { ...receipt(offer), summary: "new" });
  assert.equal(call("claim", "C").handoff_summary, "1");
});

for (const days of [undefined, 2]) test("old notes leave a cleanup record across restart, days " + (days ?? 30), () => {
  const { call, restart, tick, active } = fixture({ handoffs: [[resource, { from: "A", summary: "legacy" }]] }, days);
  call("handoff", "A", { resource: "other", summary: "other" });
  tick((days ?? 30) * day - 1);
  restart();
  const offer = call("claim", "B", { ttl_seconds: 1 });
  assert.equal(offer.handoff_summary, "legacy");
  assert.ok(offer.handoff_id);
  tick(1100);
  assert.equal(active().handoff_cleanup.count, 2);
  restart();
  assert.equal(active().handoff_cleanup.total, 2);
  assert.equal(call("claim", "C").handoff_summary, undefined);
});

test("local status displays the saved cleanup even with the coordinator stopped", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-cleanup-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
  fs.mkdirSync(path.join(home, ".memro"));
  fs.writeFileSync(path.join(home, ".memro", "local-state.json"), JSON.stringify({
    handoff_cleanup: { at: day, count: 2, total: 8 }, handoffs: [[resource, { summary: "private note" }]],
  }));
  const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
  const output = execFileSync(process.execPath, [cli, "local", "status"], {
    encoding: "utf8", env: { HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_DISABLE_AUTO_UPDATE: "1",
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MEMRO_KEYCHAIN: "off" },
  });
  assert.match(output, /removed 2 expired notes on 1970-01-02 .*8 total/);
  assert.doesNotMatch(output, /private note/);
});
