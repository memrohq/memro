// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { currentStatus } from "./status.js";
import { createHmac, randomUUID } from "node:crypto";

const states = new Map([
  ["working", "working"], ["waiting_for_you", "blocked"], ["blocked", "blocked"],
  ["idle", "idle"], ["finished", "completed"], ["completed", "completed"],
  ["stopped", "stopped"], ["crashed", "failed"], ["failed", "failed"],
]);

// Runtime state comes from a session lease. Never infer approval or completion
// from its task description, a file claim, silence, or a closed connection.
export function runtimeRows(claims) {
  const rows = new Map();
  for (const c of claims) {
    if (c.machine || !c.session_id || c.resource !== "agents/" + c.session_id) continue;
    const s = currentStatus(c.status) || {};
    const current = rows.get(c.session_id);
    if (current && (c.released_at || Date.parse(current.updated_at) > Date.parse(c.heartbeat_at))) continue;
    rows.set(c.session_id, {
      session: c.session_id, run_id: c.lease_id || null, state: states.get(s.state) || "unknown",
      machine: s.machine || c.machine || "local", updated_at: c.heartbeat_at,
      parent_session: c.parent_session || s.parent_session || null,
      task: s.task || "", waiting_reason: s.waiting_reason || null,
      repo: s.repo || "", branch: s.branch || "", files: [],
    });
  }
  for (const c of claims) {
    if (!c.machine && !c.released_at && !/^(agents|plans)\//.test(c.resource)) rows.get(c.session_id)?.files.push(c.resource);
  }
  return rows;
}

// One lease expiry timer per coordinator. With no subscribers a change
// costs only a size check. Slow readers must reconnect for a new snapshot.
export function runtimeFeed(readClaims) {
  const readers = new Set();
  let previous = new Map(), timer;
  function snapshot() {
    const claims = readClaims();
    let expiry = Infinity;
    for (const c of claims) {
      const at = Date.parse(c.expires_at);
      if (Number.isFinite(at)) expiry = Math.min(expiry, at);
    }
    clearTimeout(timer);
    if (expiry !== Infinity) timer = setTimeout(refresh, Math.max(1, expiry - Date.now())).unref();
    return runtimeRows(claims);
  }
  function write(res, event) {
    if (res.writableNeedDrain) return res.destroy();
    res.write(JSON.stringify(event) + "\n");
  }
  function publish(type, agent) {
    for (const res of readers) write(res, { type, agent });
  }
  function refresh() {
    if (!readers.size) return;
    const next = snapshot();
    for (const [id, agent] of next) {
      let prior = previous.get(id);
      // Release and reacquire may be coalesced into a single refresh.
      if (prior && prior.run_id !== agent.run_id) {
        publish("agent.disconnected", { ...prior, state: "disconnected" });
        prior = null;
      }
      if (!prior) publish("agent.registered", agent);
      if (prior?.state !== agent.state) {
        publish(agent.state === "working" ? "agent.started" : "agent." + agent.state, agent);
      }
    }
    for (const [id, agent] of previous) {
      if (!next.has(id)) publish("agent.disconnected", { ...agent, state: "disconnected" });
    }
    previous = next;
  }
  function subscribe(res) {
    if (readers.size >= 64) return res.writeHead(503).end();
    if (readers.size) refresh();
    else previous = snapshot();
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    readers.add(res);
    res.once("close", () => {
      readers.delete(res);
      if (!readers.size) { clearTimeout(timer); previous.clear(); }
    });
    write(res, { type: "snapshot", agents: [...previous.values()] });
  }
  let queued = false;
  function changed() {
    if (queued || !readers.size) return;
    queued = true;
    queueMicrotask(() => { queued = false; refresh(); });
  }
  function close() {
    clearTimeout(timer);
    const pending = [...readers];
    readers.clear();
    previous.clear();
    for (const res of pending) {
      if (res.writableNeedDrain) res.destroy();
      else res.end();
    }
  }
  return { subscribe, changed, close };
}

export async function* runtimeEvents({ port, token }, signal) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) throw Error("Start the local coordinator first.");
  const url = "http://127.0.0.1:" + port;
  const nonce = randomUUID();
  const health = await fetch(url + "/health?nonce=" + nonce, { redirect: "error", signal: AbortSignal.timeout(1500) });
  if (!health.ok || (await health.json()).proof !== createHmac("sha256", token).update(nonce).digest("hex")) {
    throw Error("Could not verify the local coordinator.");
  }
  const res = await fetch(url + "/coordination/runtime/stream", {
    headers: { Authorization: "Bearer " + token }, redirect: "error", signal,
  });
  if (!res.ok) throw Error("Local event stream unavailable (" + res.status + "). Check the coordinator version.");
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of res.body) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop();
    for (const line of lines) yield JSON.parse(line);
  }
  throw Error("Coordinator disconnected. Run the command again to reconnect.");
}

export async function agentCommand(args, connect, out = console.log) {
  const [action, id, flag, until] = args;
  const valid = (action === "list" || action === "--watch") && args.length === 1 ||
    action === "inspect" && id && args.length === 2 ||
    action === "wait" && id && flag === "--until" && args.length === 4 &&
    [...states.values(), "disconnected"].includes(until);
  if (!valid) throw Error("Use agent list, agent inspect <id>, agent wait <id> --until <state>, or events --watch.");
  const local = await connect();
  if (!local) throw Error("Local coordinator unavailable. Run memro doctor.");
  for await (const event of runtimeEvents(local)) {
    if (action === "--watch") { out(JSON.stringify(event)); continue; }
    if (action === "list") return out(JSON.stringify(event.agents));
    const row = event.type === "snapshot" ? event.agents.find(a => a.session === id) : event.agent;
    if (action === "inspect" && !row) throw Error("Unknown agent session: " + id);
    if (row?.session !== id) continue;
    if (action === "inspect" || row.state === until) return out(JSON.stringify(row));
    if (["disconnected", "failed", "stopped", "completed"].includes(row.state)) {
      throw Error("Agent " + id + " reached " + row.state + " before " + until);
    }
  }
}
