// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// Only the operator chooses an adapter. Inbox data never selects a module,
// becomes a command line, or answers an approval prompt.
export async function loadAdapter(file) {
  if (!file || !file.endsWith(".mjs") || file.includes("://") || /^[\\/]{2}/.test(file)) {
    throw Error(`Use ${cliCommand()} listen --adapter ./trusted-adapter.mjs`);
  }
  const { onMessage } = await import(pathToFileURL(path.resolve(file)).href);
  if (typeof onMessage !== "function") throw Error("The adapter must export an onMessage function.");
  return onMessage;
}

export async function listen(request, onMessage, { signal, log = console.log, pollMs = 3000 } = {}) {
  const session = "listener:" + randomUUID();
  const identity = { session_id: session, resource: "agents/" + session };
  const inbox = "inbox/" + session;
  const seen = new Map();
  let lease, state, since, failure;
  let pending = Promise.resolve();
  async function call(route, body) {
    const res = await request("/coordination/" + route, body, session);
    if (!res.ok) throw Error("Listener request failed (" + res.status + `). Check ${cliCommand()} doctor.`);
    return res.data;
  }
  function report(next) {
    const job = pending.then(() => register(next));
    pending = job.catch(err => { failure = err; });
    return job;
  }
  async function register(next) {
    if (failure) throw failure;
    next ??= state;
    if (state !== next) since = new Date().toISOString();
    state = next;
    const result = await call("claim", { ...identity, ttl_seconds: 120, intent: next + " · terminal listener",
      status: { v: 1, state, state_since: since, tool: "listener", machine: os.hostname(), platform: process.platform } });
    if (!result?.granted || !result.lease_id) throw Error("Couldn't register the terminal listener.");
    lease = result.lease_id;
  }
  let timer, outcome = "abandoned";
  try {
    await report("idle");
    log("Listening as " + session + ". Press Ctrl+C to stop.");
    timer = setInterval(() => {
      if (!failure) report();
    }, 40000);
    while (!signal?.aborted) {
      if (failure) throw failure;
      const { intents } = await call("active?resource=" + encodeURIComponent(inbox));
      for (const [id, expires] of seen) if (expires <= Date.now()) seen.delete(id);
      const messages = (intents || []).filter(m => m.resource === inbox && typeof m.id === "string" && m.id &&
        m.session_id !== "memro-stuck" && typeof m.intent === "string" && m.intent.trim())
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      for (const m of messages) {
        if (signal?.aborted) break;
        const expires = Date.parse(m.expires_at);
        if (seen.has(m.id) || !(expires > Date.now())) continue;
        await report("working");
        if (signal?.aborted) break;
        if (expires > Date.now()) {
          seen.set(m.id, expires);
          await onMessage(Object.freeze({ id: m.id, session, from: m.session_id, text: m.intent }), { signal });
          if (m.receipt_requested === true && !m.received_at) {
            await call("message-receipts", { ids: [m.id], session_id: session }).catch(() => {});
          }
        }
        await report("idle");
      }
      if (!signal?.aborted) await delay(pollMs, undefined, { signal }).catch(err => {
        if (err.name !== "AbortError") throw err;
      });
    }
    outcome = "completed";
  } finally {
    clearInterval(timer);
    await pending;
    if (lease) await call("release", { ...identity, lease_id: lease, status: outcome })
      .catch(() => log("Couldn't release listener status. It will expire shortly."));
  }
}
