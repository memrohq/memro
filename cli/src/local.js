// Memro's local coordinator (memro ADR 0038): holds this machine's file claims
// in memory on 127.0.0.1, so agents on one machine coordinate in milliseconds
// and never touch the cloud per edit. Every few seconds it syncs one batch to
// Memro: what this machine holds, agent statuses and conflict events; it gets
// back what other machines hold (advisory: other checkouts only meet at merge
// time) and messages for its agents.
//
// `memro connect` copies this file to ~/.memro/hooks/memro-local.mjs next to
// the hook, which starts it on demand, so it imports nothing but Node
// built-ins. It speaks the cloud's /coordination/* API for the calls the hook
// makes. ~/.memro/local.json holds its port and token; `memro local on|off`
// sets "enabled".

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_PORT = 47817;
const SYNC_EVERY_MS = 2000;
const SYNC_IDLE_MS = 10000; // heartbeat: the cloud forgets a machine silent for 30 s
const MAX_EVENTS = 1000;

export const localFile = () => path.join(os.homedir(), ".memro", "local.json");
// Claims survive a restart: saved shortly after each change and on shutdown.
const stateFile = () => path.join(os.homedir(), ".memro", "local-state.json");
export function readLocal() {
  try { return JSON.parse(fs.readFileSync(localFile(), "utf8")); } catch { return {}; }
}
function writeLocal(patch) {
  const next = { ...readLocal(), ...patch };
  fs.mkdirSync(path.dirname(localFile()), { recursive: true });
  fs.writeFileSync(localFile(), JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  return next;
}

/** Same rule as the server's overlapsSQL: the path itself, a folder holding
 * it, or a path inside it; URLs only match exactly. */
export function overlaps(a, b) {
  if (a === b) return true;
  if (a.includes("://") || b.includes("://")) return false;
  return a.startsWith(b + "/") || b.startsWith(a + "/");
}

/** The server's NormalizeResource: trim, and clean paths ("./a//b" → "a/b"). */
export function normalize(r = "") {
  r = String(r).trim();
  if (!r || r.includes("://") || !r.includes("/")) return r;
  const abs = r.startsWith("/");
  const parts = [];
  for (const p of r.split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return (abs ? "/" : "") + parts.join("/");
}

const TAGS = /( \[[^\]]+\])+$/;

/** The folders holding r, as the server's containingFolders: "a/b/c" → ["a", "a/b"]. */
const foldersOf = (r) => {
  if (r.includes("://")) return [];
  const out = [];
  for (let i = 1; i < r.length; i++) if (r[i] === "/") out.push(r.slice(0, i));
  return out;
};

/** The coordinator's state and API, without the network, so tests drive it directly. */
export function createCoordinator({ now = () => Date.now(), shareIntents = true, initial = {}, onChange = () => {} } = {}) {
  const leases = new Map(); // resource → lease
  const below = new Map(); // folder → resources held inside it, so overlap checks cost one lookup per level
  const handoffs = new Map(); // resource → { summary, from }
  let events = [];
  let remote = { presence: [], intents: [] };
  let dirty = true;
  const changed = () => {
    dirty = true;
    onChange();
  };

  const iso = (t) => new Date(t).toISOString();
  const drop = (r) => {
    leases.delete(r);
    for (const f of foldersOf(r)) {
      const set = below.get(f);
      set?.delete(r);
      if (set?.size === 0) below.delete(f);
    }
  };
  const add = (l) => {
    leases.set(l.resource, l);
    for (const f of foldersOf(l.resource)) (below.get(f) || below.set(f, new Set()).get(f)).add(l.resource);
  };
  const alive = (l) => (l && l.expires > now() ? l : (l && drop(l.resource), null));
  for (const l of initial.leases || []) if (l.expires > now()) add({ ...l });
  for (const [r, h] of initial.handoffs || []) handoffs.set(r, h);
  const live = () => {
    for (const l of [...leases.values()]) alive(l);
    return [...leases.values()];
  };
  /** Another session's live lease on resource, a folder holding it, or a path inside it. */
  const blocking = (resource, session) => {
    const other = (l) => alive(l) && l.session !== session;
    for (const r of [resource, ...foldersOf(resource)]) if (other(leases.get(r))) return leases.get(r);
    for (const r of below.get(resource) || []) if (other(leases.get(r))) return leases.get(r);
    return null;
  };
  const asClaim = (l) => ({
    lease_id: l.id, agent: "local", resource: l.resource, reason: l.intent, session_id: l.session,
    created_at: iso(l.created), heartbeat_at: iso(l.heartbeat), expires_at: iso(l.expires),
  });

  function claim({ resource, intent = "", session_id: session = "default", ttl_seconds: ttl = 900 }) {
    resource = normalize(resource);
    if (!resource) return [400, "resource is required"];
    const t = now();
    const held = blocking(resource, session);
    if (held) {
      return [200, {
        granted: false, holder: "local", holder_session: held.session, intent: held.intent, expires_at: iso(held.expires),
        ...(held.resource !== resource ? { holder_resource: held.resource } : {}),
      }];
    }
    const expires = t + Math.max(1, Math.min(Number(ttl) || 900, 7200)) * 1000;
    let l = alive(leases.get(resource));
    const fresh = !l;
    if (l) Object.assign(l, { expires, heartbeat: t, intent: intent || l.intent });
    else add((l = { id: crypto.randomUUID(), resource, session, intent, created: t, heartbeat: t, expires }));
    if (fresh || intent) changed();
    const out = { granted: true, lease_id: l.id, expires_at: iso(expires) };
    const h = handoffs.get(resource);
    if (fresh && h && h.from !== session) Object.assign(out, { handoff_summary: h.summary, handoff_from: h.from });
    // Other machines are advisory: their checkouts only meet at merge time.
    const elsewhere = remote.presence.filter((p) => overlaps(p.resource, resource) && p.session !== session);
    if (elsewhere.length) out.elsewhere = elsewhere.map((p) => ({ holder_session: p.session, resource: p.resource, intent: p.intent, machine: p.machine }));
    return [200, out];
  }

  function release({ resource, session_id: session = "default" }) {
    resource = normalize(resource);
    const l = alive(leases.get(resource));
    if (!l || l.session !== session) return [404, "Active lease not found or not owned by caller"];
    drop(resource);
    changed();
    return [200, { released: true, resource }];
  }

  function handoff({ resource, session_id: session = "default", summary = "" }) {
    resource = normalize(resource);
    const l = alive(leases.get(resource));
    if (l && l.session !== session) return [409, "Resource is held by another agent or session"];
    drop(resource);
    handoffs.set(resource, { summary, from: session });
    changed();
    return [200, { handed_off: true, resource }];
  }

  function active() {
    const local = live().map(asClaim);
    const others = remote.presence.map((p) => ({
      agent: p.machine, machine: p.machine, resource: p.resource, reason: p.intent, session_id: p.session,
      created_at: p.since, heartbeat_at: p.updated_at,
    }));
    return [200, { claims: [...local, ...others], intents: remote.intents }];
  }

  function addEvents({ events: list = [] }) {
    if (!Array.isArray(list) || !list.length) return [400, "events must hold 1 to 50 events"];
    events = [...events, ...list.slice(0, 50)].slice(-MAX_EVENTS);
    dirty = true;
    return [204, null];
  }

  /** The batch for the cloud, and what to do with its answer. */
  function syncPayload(machine) {
    const changed = dirty;
    const sent = events;
    const payload = {
      machine_id: machine,
      changed,
      leases: live().map((l) => ({
        resource: l.resource, session: l.session, since: iso(l.created),
        intent: shareIntents ? l.intent : (l.intent.match(TAGS)?.[0] || "").trim(),
      })),
      events: sent.slice(0, 200),
    };
    return {
      payload,
      done(answer) {
        events = events.slice(payload.events.length);
        if (changed) dirty = false;
        remote = { presence: answer?.presence || [], intents: answer?.intents || [] };
      },
    };
  }

  const routes = {
    "POST /coordination/claim": claim,
    "POST /coordination/release": release,
    "POST /coordination/handoff": handoff,
    "GET /coordination/active": active,
    "POST /coordination/events": addEvents,
  };
  /** Take over a claim this machine made in the cloud while the coordinator was down. */
  function adopt({ resource, session, intent = "", expires }) {
    resource = normalize(resource);
    if (!resource || expires <= now() || blocking(resource, session) || alive(leases.get(resource))) return false;
    add({ id: crypto.randomUUID(), resource, session, intent, created: now(), heartbeat: now(), expires });
    changed();
    return true;
  }

  const snapshot = () => ({ leases: live(), handoffs: [...handoffs] });
  return { routes, syncPayload, adopt, snapshot, isDirty: () => dirty || events.length > 0 };
}

/** Run the coordinator: listen on 127.0.0.1, sync to Memro. Resolves once listening. */
export async function serve({ port = DEFAULT_PORT, cloud = cloudConfig(), fetchImpl = fetch } = {}) {
  const settings = readLocal();
  const token = settings.token || crypto.randomBytes(24).toString("hex");
  const machine = settings.machine_id || crypto.randomUUID();
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(stateFile(), "utf8")); } catch { /* first start */ }
  let saveTimer = null;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    try { fs.writeFileSync(stateFile(), JSON.stringify(c.snapshot()), { mode: 0o600 }); } catch { /* best effort */ }
  };
  const c = createCoordinator({
    shareIntents: settings.share_intents !== false,
    initial: saved,
    onChange: () => { saveTimer ||= setTimeout(save, 200); },
  });

  const server = http.createServer(async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { "Content-Type": typeof body === "string" ? "text/plain" : "application/json" });
      res.end(body == null ? "" : typeof body === "string" ? body : JSON.stringify(body));
    };
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/health") return send(200, { ok: true, machine_id: machine });
    // Only the hooks (which read the token from local.json) may call it, not web pages.
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, "Missing or wrong local token");
    const route = c.routes[`${req.method} ${url.pathname}`];
    if (!route) return send(404, "Not served by the local coordinator");
    let body = {};
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, "Invalid JSON body"); }
    }
    const [code, out] = route(body);
    send(code, out);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    // A large backlog: a burst of hooks connecting at once must queue, not be refused.
    server.listen({ port, host: "127.0.0.1", backlog: 4096 }, resolve);
  });
  writeLocal({ port: server.address().port, token, machine_id: machine, pid: process.pid });

  let last = 0;
  const tick = async () => {
    if (!cloud || (!c.isDirty() && Date.now() - last < SYNC_IDLE_MS)) return;
    const { payload, done } = c.syncPayload(machine);
    try {
      const res = await fetchImpl(`${cloud.api}/coordination/sync`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cloud.apiKey}`, "Content-Type": "application/json", "X-Session-Id": `local:${machine}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        done(await res.json());
        last = Date.now();
      }
    } catch { /* offline: keep working locally, send next time */ }
  };
  const timer = setInterval(tick, SYNC_EVERY_MS);
  timer.unref?.();
  if (cloud) await adoptCloudClaims(cloud, c, fetchImpl);
  tick();
  return {
    server, coordinator: c, port: server.address().port, token, machine, tick,
    close: () => { clearInterval(timer); save(); server.close(); },
  };
}

/** The checkout tag ("<folder>@<host>") on a claim's intent, as the hook writes it. */
const checkoutTag = (intent = "") =>
  [...((intent.match(TAGS)?.[0] || "").matchAll(/\[([^\]]+)\]/g))].map((m) => m[1]).find((t) => !/^(herdr|t3|orca) /.test(t)) || "";

/** While the coordinator was down, this machine's hooks claimed through the
 * cloud. Take those claims over and release the cloud copies, so each file is
 * held in one place. Claims are this machine's when their checkout is on this host. */
export async function adoptCloudClaims(cloud, c, fetchImpl = fetch, host = os.hostname()) {
  const headers = { Authorization: `Bearer ${cloud.apiKey}`, "Content-Type": "application/json" };
  let claims = [];
  try {
    const res = await fetchImpl(`${cloud.api}/coordination/active`, { headers, signal: AbortSignal.timeout(5000) });
    if (res.ok) ({ claims = [] } = await res.json());
  } catch { return 0; }
  let adopted = 0;
  for (const cl of claims) {
    if (cl.machine || !checkoutTag(cl.reason).endsWith(`@${host}`)) continue; // another machine's, or one synced as presence
    const expires = Date.parse(cl.expires_at);
    if (!c.adopt({ resource: cl.resource, session: cl.session_id, intent: cl.reason, expires })) continue;
    adopted++;
    await fetchImpl(`${cloud.api}/coordination/release`, {
      method: "POST", headers: { ...headers, "X-Session-Id": cl.session_id },
      body: JSON.stringify({ resource: cl.resource, session_id: cl.session_id, status: "completed" }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }
  return adopted;
}

/** The cloud key memro connect saved, like the hook's loadConfig. */
export function cloudConfig(env = process.env) {
  let creds = {};
  try { creds = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".memro", "credentials.json"), "utf8")); } catch { /* none */ }
  const apiKey = env.MEMRO_API_KEY || creds.api_key;
  const api = (env.MEMRO_API_URL || creds.api_url || "https://api.memro.co").replace(/\/+$/, "");
  return apiKey ? { api, apiKey } : null;
}

// realpath: see hook.js; without it a symlinked path exited at once and never listened.
if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] || ".")).href) {
  // A second copy finds the port taken and exits: one coordinator per machine.
  serve({ port: Number(process.env.MEMRO_LOCAL_PORT) || readLocal().port || DEFAULT_PORT }).then((s) => {
    for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { s.close(); process.exit(0); });
  }, () => process.exit(0));
}
