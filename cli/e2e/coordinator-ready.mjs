// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { coordinatorProven } from "../src/hook.js";

// The installed hook can finish via the cloud before its detached coordinator
// listens. Wait only during startup, never retry a claim or a measured sync.
export async function coordinatorReady(name, settings, { timeout = 8000, probe = fetch } = {}) {
  const end = Date.now() + timeout;
  let reason = "settings not published";
  while (Date.now() < end) {
    let local;
    try { local = settings(); } catch (error) {
      // local.json is rewritten in place at startup.
      if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
    }
    if (local?.token && local.port) {
      const nonce = randomUUID();
      const signal = AbortSignal.timeout(Math.max(1, Math.min(1000, end - Date.now())));
      try {
        const res = await probe(`http://127.0.0.1:${local.port}/health?nonce=${nonce}`, { signal, redirect: "error" });
        if (!res.ok) throw new Error(`${name} health returned HTTP ${res.status}`);
        const body = await res.json();
        if (!body?.ok || !coordinatorProven(body, local.token, nonce)) {
          throw new Error(`${name} health did not match its coordinator`);
        }
        return;
      } catch (error) {
        if (!signal.aborted && error.cause?.code !== "ECONNREFUSED") throw error;
        reason = signal.aborted ? "health timed out" : "connection refused";
      }
    }
    await sleep(Math.max(0, Math.min(75, end - Date.now())));
  }
  throw new Error(`${name} coordinator was not ready within ${timeout} ms (${reason})`);
}
