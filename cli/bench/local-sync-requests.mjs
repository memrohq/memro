// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Claims-only request-rate comparison for one machine with four agents.
// Each agent edits ten files per minute, one claim + release per edit.
// No API key or external service is used; cloud requests are counted locally.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-sync-bench-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { serve } = await import("../src/local.js");
let syncs = 0;
const instance = await serve({ port: 0, cloud: { api: "https://fake.invalid", apiKey: "placeholder" }, fetchImpl: async () => {
  syncs++;
  return { ok: true, json: async () => ({ presence: [], intents: [] }) };
} });
const base = `http://127.0.0.1:${instance.port}`;
const headers = { Authorization: `Bearer ${instance.token}`, "Content-Type": "application/json" };
const edit = async (route, resource, session) => {
  const response = await fetch(base + route, { method: "POST", headers, body: JSON.stringify({ resource, session_id: session, repo_id: "bench-repo" }) });
  if (!response.ok) throw new Error(`${route}: ${response.status}`);
  if (route.endsWith("/claim") && !(await response.json()).granted) throw new Error("unexpected local denial");
};
try {
  await new Promise((resolve) => setTimeout(resolve, 100)); // discard startup sync
  syncs = 0;
  const start = Date.now();
  const end = start + 60_000;
  let cycle = 0;
  const agents = Array.from({ length: 4 }, (_, i) => (async () => {
    while (Date.now() < end) {
      const resource = `repo/agent-${i}-${cycle++}.js`;
      const session = `agent-${i}`;
      await edit("/coordination/claim", resource, session);
      await edit("/coordination/release", resource, session);
      await new Promise((resolve) => setTimeout(resolve, 6000));
    }
  })());
  await Promise.all(agents);
  await instance.tick(true);
  const before = 4 * 10 * 2; // 4 agents × 10 edits/min × claim and release.
  const after = syncs;
  console.log(JSON.stringify({ workload: "1 machine × 4 agents; 10 claim/release edit cycles each per minute", before_requests_per_minute: before, after_sync_requests_per_minute: after, reduction_percent: Number((100 * (before - after) / before).toFixed(1)) }, null, 2));
} finally {
  instance.close();
  fs.rmSync(home, { recursive: true, force: true });
}
