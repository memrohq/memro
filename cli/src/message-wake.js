// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { idleSession } from "./status.js";
import fs from "node:fs";
import { spawn } from "./child.js";
import { deliverToWindow } from "./remote-runner.js";
import { fileURLToPath, pathToFileURL } from "node:url";

const MESSAGE_WAKE = "You have a new Memro message available in your inbox. Keep working on your current task; only change direction if the user explicitly asks you to.";

export async function messageWakeOutcomes(intents = [], runs = [], deliver = deliverToWindow, revalidate = async (run) => run) {
  const idle = new Map(runs.filter((run) => idleSession(run.state) && run.workspace?.verified === true)
    .map((run) => [run.session_id, run]));
  const bySession = new Map();
  for (const item of intents) {
    const target = /^inbox\/(.+)$/.exec(String(item.resource || ""))?.[1];
    if (!target || !idle.has(target) || !item.id) continue;
    if (!bySession.has(target)) bySession.set(target, []);
    bySession.get(target).push(item.id);
  }
  const outcomes = [];
  for (const [session, ids] of bySession) {
    const expected = idle.get(session);
    let status = "not-issued";
    let current = null;
    try { current = await revalidate(expected); } catch { /* no prompt was sent */ }
    if (current && current.session_id === expected.session_id && current.run_id === expected.run_id
        && current.generation === expected.generation && idleSession(current.state) && current.workspace?.verified === true) {
      try { status = deliver(current, MESSAGE_WAKE)?.status || status; } catch { status = "unknown"; }
    }
    for (const id of ids) outcomes.push({ id, status });
  }
  return outcomes;
}

async function currentRun(local, expected) {
  if (typeof local?.url !== "string" || typeof local?.token !== "string") return null;
  const response = await fetch(`${local.url}/coordination/active`, {
    headers: { Authorization: `Bearer ${local.token}` },
    signal: AbortSignal.timeout(1000),
  });
  if (!response.ok) return null;
  const { claims = [] } = await response.json();
  const claim = claims.find((item) => item.agent === "local" && item.resource === `agents/${expected.session_id}`
    && item.session_id === expected.session_id && item.lease_id === expected.run_id);
  if (!claim) return null;
  return {
    ...expected,
    run_id: claim.lease_id,
    generation: claim.lease_id,
    state: claim.status?.state,
    workspace: claim.status?.workspace,
  };
}

// The coordinator serializes batches. Keep one isolated child warm during a
// burst, then retire it. Never retry an ambiguous delivery after child exit.
export function createMessageWakeWorker(launch = spawn) {
  let child, idleTimer, pending;
  const close = () => {
    clearTimeout(idleTimer);
    const old = child;
    child = null;
    old?.kill();
    pending?.(null);
    pending = null;
  };
  const wake = (options) => new Promise(resolve => {
    if (pending) return resolve(null);
    clearTimeout(idleTimer);
    pending = resolve;
    try {
      if (!child) {
        const worker = launch(process.execPath, [fileURLToPath(import.meta.url)], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
        child = worker;
        const lost = () => { if (worker === child) close(); };
        worker.once("error", lost);
        worker.once("exit", lost);
        worker.once("disconnect", lost);
        worker.on("message", (outcomes) => {
          if (worker !== child || !pending) return;
          pending(outcomes);
          pending = null;
          idleTimer = setTimeout(close, 15000);
          idleTimer.unref?.();
        });
      }
      const target = child;
      target.send(options, err => { if (err && target === child) close(); });
    } catch { close(); }
  });
  wake.close = close;
  return wake;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href && process.send) {
  process.on("message", async (options) => {
    let result = null;
    try {
      result = await messageWakeOutcomes(options.intents, options.runs, deliverToWindow, run => currentRun(options.local, run));
    } catch { /* unknown outcome */ }
    if (process.connected) process.send(result);
  });
}
