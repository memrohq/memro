// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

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

import { migrationRequest } from "./migrations.js";
import { dashboard } from "./local-dashboard.js";
import { runtimeFeed } from "./agent-events.js";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { verifiedBinary } from "./blood-download.js";
import fs from "node:fs";
import http from "node:http";
import { previewContext, rankPermitted } from "./memory-context.js";
import { fitSearchBudget } from "./recall-budget.js";
import os from "node:os";
import path from "node:path";
import { memroHome } from "./home.js";
import { blocksSecret } from "./memory-secrets.js";
import { accountConfig, readCredentials } from "./keychain.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "./child.js";
import { hookUpdatesEnabled, installingHooks, readHookVersion, shouldReplaceHook } from "./hook-version.js";
import { startConflictMonitor, supersededCheckouts } from "./conflicts.js";
import { readSeen } from "./inbox-seen.js";
import { createMessageWakeWorker } from "./message-wake.js";
import { currentStatus, idleSession, readState, staleStatus, setConflicts as persistConflicts } from "./status.js";
import { startsTasks, TASK_CHECK_MS } from "./task-pickup.js";
import { lightSearch } from "./light-search.js";
import { portOccupiedExit } from "./coordinator-discovery.js";
import { acquireWriter, lightDatabase, openLightStore, sqliteAvailable, sqliteMessage } from "./light-store.js";
import { createSearch, savedImportance, embeddingQuery, relativeDay, opposingRule } from "./local-search.js";

export const DEFAULT_PORT = 47817;
const SYNC_EVERY_MS = 2000;
const SYNC_FAST_MS = 250;
const TASK_RETRY_MS = Number(process.env.MEMRO_TASK_RETRY_MS) || 5000;
const SYNC_IDLE_MS = 10000; // heartbeat: the cloud forgets a machine silent for 30 s
const FAST_GRACE_MS = 5 * 60 * 1000;
const MAX_EVENTS = 1000;
const STREAM_RETRY_INITIAL_MS = 500;
const STREAM_RETRY_MAX_MS = 30_000;

export function nextStreamRetry(delay) {
  return Math.min(STREAM_RETRY_MAX_MS, Math.max(STREAM_RETRY_INITIAL_MS, Number(delay) || STREAM_RETRY_INITIAL_MS) * 2);
}

export function createStreamRetryBackoff() {
  let delay = STREAM_RETRY_INITIAL_MS;
  return {
    failed() { const current = delay; delay = nextStreamRetry(delay); return current; },
    connected() { delay = STREAM_RETRY_INITIAL_MS; },
  };
}

export const localFile = () => path.join(memroHome(), ".memro", "local.json");
// Remembered facts on a machine with no account (#364), kept in this one file.
export const memoryFile = () => path.join(memroHome(), ".memro", "local-memory.sqlite");
// Nothing is ever dropped: past this many, `memro remember` suggests moving to an account.
const WARN_AT = 50000;

// Match the API's Unicode code-point limit. Most saves need no scan,
// and even an oversized request never allocates an unbounded array.
export const memoryMaxChars = 10_000;
export function memoryTooLong(text) {
  return text.length > memoryMaxChars &&
    (text.length > 2 * memoryMaxChars || [...text].length > memoryMaxChars);
}

/** Local POST /memory and GET /search. Keyword search stays synchronous
 * for hooks. Optional model inference runs in a separate worker. */
export function createLocalMemory({ file = memoryFile(), idleMs, now = () => Date.now() } = {}) {
  const database = lightDatabase(file);
  const store = openLightStore(database);
  const identity = fs.statSync(database, { bigint: true });
  const revision = store.db.prepare("PRAGMA data_version");
  let version = revision.get().data_version;
  let items = store.records();
  const semantic = lightSearch(database, store, idleMs);
  // One small, private repeat result per coordinator. Only cache complete
  // local indexes. Imported validity windows require a fresh clock check.
  let temporal = items.some(m => m.valid_from || m.valid_until);
  let lastRecall, uncertainSave = false;
  // The writer lock covers this index. Keep exported receipts out of recall.
  function readReceipts(rows) {
    const result = new Map();
    for (const row of rows) if (row.save_id) result.set(row.save_id, row);
    for (const { record } of store.db.prepare(`SELECT record FROM notes WHERE exported=1 AND record LIKE '%"save_id"%'`).iterate()) {
      const row = JSON.parse(record);
      if (row.save_id) result.set(row.save_id, row);
    }
    return result;
  }
  let receipts = readReceipts(items);
  const checkRules = fs.existsSync(path.join(path.dirname(file), "check-contradictions"));
  let index = createSearch({ immutable: true, checkRules }); // remember replaces the array on every save
  index.warm(items).catch(() => { /* a damaged entry: the query reports it */ });
  const changed = () => [503, { message: "Cannot confirm the current local history. Restart the offline coordinator." }];
  // data_version observes commits by other SQLite connections (including WAL),
  // not a replacement of the file behind this connection or our own inserts.
  function currentVersion() {
    const stat = fs.statSync(database, { bigint: true });
    if (stat.dev !== identity.dev || stat.ino !== identity.ino) throw Error("Local history replaced");
    return revision.get().data_version;
  }
  function refreshHistory() {
    try {
      const nextVersion = currentVersion();
      if (version === nextVersion) return true;
      // Stage both arrays. A failed read must leave the active offsets intact.
      const offsets = [];
      const rows = store.records(offsets);
      const nextReceipts = readReceipts(rows);
      if (nextVersion !== currentVersion()) return false;
      // Embedding writes also change data_version. Do not restart the worker
      // for its own writes or reuse vector offsets across a changed history.
      if (!isDeepStrictEqual(offsets, store.sequences) || !isDeepStrictEqual(items, rows)) {
        items = rows;
        store.sequences.length = 0;
        for (const seq of offsets) store.sequences.push(seq);
        temporal = rows.some(m => m.valid_from || m.valid_until);
        lastRecall = undefined;
        index = createSearch({ immutable: true, checkRules });
        semantic.reload();
      }
      receipts = nextReceipts;
      version = nextVersion;
      return true;
    } catch { return false; }
  }
  return {
    close() { store.close(); return semantic.close(); },
    get supportsEmbeddings() { return true; },
    get workerRunning() { return semantic.running; },
    get indexed() { return semantic.indexed || 0; },
    remember({ content, memory_type: type = "semantic", project_id: project = "", saved_by, saved_via, session_id, save_id, importance, source, replaces, metadata }) {
      if (!refreshHistory()) return changed();
      const text = typeof content === "string" ? content.trim() : "";
      if (!text) return [400, "content is required"];
      if (memoryTooLong(text)) return [400, { message: "Content exceeds the 10,000 character limit. Split it into smaller memories." }];
      if (save_id !== undefined && (typeof save_id !== "string" ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(save_id))) {
        return [400, { message: "save_id must be a lowercase UUID" }];
      }
      if (save_id && (typeof type !== "string" || !type || type.length > 40 ||
          typeof project !== "string" || project.length > 200)) return [400, { message: "Invalid save scope or type" }];
      if (importance !== undefined && ![1, 2, 3].includes(importance)) return [400, { message: "importance must be 1, 2 or 3" }];
      const item = { ...savedImportance({ content: text, memory_type: type, saved_by, importance, source: source || metadata?.source, replaces }), id: crypto.randomUUID(), ...(save_id && { save_id }),
        ...((saved_via === "cli" || saved_via === "mcp") && { saved_via }),
        ...(typeof saved_by === "string" && { saved_by: saved_by.slice(0, 140) }),
        ...(typeof session_id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(session_id) && { session_id }),
        content: text, memory_type: String(type).slice(0, 40),
        project_id: String(project || "").slice(0, 200), created_at: new Date(now()).toISOString() };
      if (blocksSecret(file, item)) return [400, { message: "Possible secret. Remove credentials before saving." }];
      if (save_id) {
        if (uncertainSave) return [503, { message: "Restart the coordinator before retrying this save." }];
        const prior = receipts.get(save_id);
        if (prior) {
          if (prior.content !== text || prior.project_id !== project || prior.memory_type !== type ||
              (importance !== undefined && importance !== (prior.importance ?? 2))) {
            return [409, { message: "save_id already used for a different note" }];
          }
          return [200, { id: prior.id, replayed: true, stored: items.length, limit: WARN_AT }];
        }
      }
      const previous = items;
      const next = [...previous, item];
      const conflict = checkRules && opposingRule(next, now());
      try {
        const seq = store.insert(item);
        semantic.added(seq);
      } catch (error) {
        if (!save_id) throw error;
        uncertainSave = true;
        return [503, { message: "Could not confirm memory save. Restart and retry with the same save_id." }];
      }
      lastRecall = undefined;
      if (save_id) receipts.set(save_id, item);
      items = next;
      index.appended(previous, items);
      return [200, { id: item.id, stored: items.length, limit: WARN_AT, ...(conflict && { possible_contradiction: conflict }) }];
    },
    context(request, preview = false) {
      const empty = [200, preview ? { context: null } : { results: [] }];
      try {
        if (!refreshHistory()) return empty;
        const rules = path.join(path.dirname(file), "context-policy.json");
        const before = fs.readFileSync(rules);
        const policy = JSON.parse(before.toString("utf8"));
        const history = items;
        let ranked = false;
        const results = rankPermitted(items, request, policy, (rows, query) => {
          ranked = true;
          return createSearch().rank(rows, query, { project: policy.project, limit: 20, now: now() });
        });
        if (!ranked || (preview && policy.project !== policy.project.trim())) return empty;
        const response = preview ? { context: previewContext(results, request.query, policy) } : { results };
        if (!refreshHistory() || items !== history || !before.equals(fs.readFileSync(rules))) return empty;
        return [200, response];
      } catch { return empty; }
    },
    search({ query = "", limit = "10", project_id: project = "", mode, distinct: requested, token_budget: budget, explain, recent }) {
      if (!refreshHistory()) return changed();
      // This project's memories and global ones, never another project's (ADR 0044).
      if (budget !== undefined && (!/^\d+$/.test(budget) || Number(budget) < 16 || Number(budget) > 1000000)) {
        return [400, { message: "invalid token_budget" }];
      }
      const distinct = requested === "true";
      const count = Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), 50);
      const ranked = (scores, fallback) => {
        const history = items;
        const results = index.rank(items, query, {
          project, now: now(), limit: distinct ? count + 1 : count, semantic: scores, distinct, explain: explain === "true", recent: recent === true,
        });
        if (!refreshHistory() || history !== items) return changed();
        const more = results.length > count;
        if (more) results.pop();
        const meta = scores ? { search_mode: "hybrid" } : fallback ? { search_mode: "keyword", fallback } : {};
        if (budget !== undefined) return [200, fitSearchBudget(results, Number(budget), meta)];
        return [200, { ...meta, results, ...(distinct && { more }) }];
      };
      if (!semantic.enabled || mode === "keyword" || !query.trim()) return ranked(null);
      const topic = embeddingQuery(query);
      if (!topic) return ranked(null);
      // Cache by the full question so two cutoffs never share a result.
      const generation = !temporal && query.length <= 1024 && !relativeDay(query) && semantic.generation;
      if (generation && lastRecall?.generation === generation && lastRecall.query === query &&
          lastRecall.project === project && lastRecall.limit === limit && lastRecall.distinct === distinct && lastRecall.budget === budget && lastRecall.explain === explain) {
        return Promise.resolve(structuredClone(lastRecall.result));
      }
      const history = items;
      return semantic.scores(topic).then(({ scores, fallback }) => {
        if (!refreshHistory()) return changed();
        if (history !== items) return ranked(null, "history_changed");
        const result = ranked(scores, fallback);
        if (result[0] === 200 && generation && scores && generation === semantic.generation && history === items) {
          lastRecall = { generation, query, project, limit, distinct, budget, explain, result: structuredClone(result) };
        }
        return result;
      });
    },
  };
}

// Claims survive a restart: saved shortly after each change and on shutdown.
const stateFile = () => path.join(memroHome(), ".memro", "local-state.json");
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
const agentsFingerprint = (presence = []) => JSON.stringify(presence
  .filter((p) => String(p.resource || "").startsWith("agents/"))
  .map((p) => [p.session, p.status?.state, p.status?.changed_files]));

export function messageWakeTargets(intents = [], runs = [], seenBySession = new Map()) {
  const idle = new Map(runs.filter((run) => idleSession(run.state) && run.workspace?.verified === true)
    .map((run) => [run.session_id, run]));
  const targets = new Set();
  for (const item of intents) {
    const target = /^inbox\/(.+)$/.exec(String(item.resource || ""))?.[1];
    if (target && idle.has(target) && !seenBySession.get(target)?.has(item.id)) targets.add(target);
  }
  return [...targets].map((session) => idle.get(session));
}

// Keep version and platform visible without publishing tasks or checkout data.
function lifecycleStatus({ v, state, state_since, event_at_ms, tool, machine, platform, hook, parent_session }) {
  return { v, state, state_since, ...(Number.isSafeInteger(event_at_ms) && { event_at_ms }), tool, machine, platform, hook: typeof hook === "string" ? hook : "unknown",
    ...(parent_session ? { parent_session } : {}) };
}

export function createCoordinator({ now = () => Date.now(), machine = "", shareIntents = true, initial = {}, handoffRetentionDays, onChange = () => {}, onMessages = () => {}, isProcessAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code !== "ESRCH"; }
} } = {}) {
  const leases = new Map(); // resource → lease
  const below = new Map(); // folder → resources held inside it, so overlap checks cost one lookup per level
  const handoffs = new Map(); // normalized resource → ordered, unacknowledged notes
  let history = Array.isArray(initial.history) ? initial.history.filter((item) => now() - Date.parse(item.released_at || 0) < 7 * 24 * 60 * 60 * 1000).slice(-500) : [];
  let events = Array.isArray(initial.events) ? initial.events.slice(-MAX_EVENTS) : [];
  let remote = { presence: [], intents: [], project_repo_ids: [] };
  // Messages between this machine's agents when it has no account (#364). With
  // an account the hooks send them to the cloud, which returns them in remote.
  let localIntents = [];
  let dirty = true;
  let revision = 0;
  let syncMode = "batch";
  // `session` is the agent whose claims changed; null means nothing a conflict scan cares about.
  const changed = (session) => {
    revision++;
    dirty = true;
    onChange(session);
  };

  const iso = (t) => new Date(t).toISOString();
  const trimHistory = () => { history = history.filter((item) => now() - Date.parse(item.released_at || 0) < 7 * 24 * 60 * 60 * 1000).slice(-500); };
  const drop = (r) => {
    leases.delete(r);
    for (const f of foldersOf(r)) {
      const set = below.get(f);
      set?.delete(r);
      if (set?.size === 0) below.delete(f);
    }
  };
  const add = (l) => {
    // Keep the previous run for history sync, but never use its terminal
    // state as the outcome of a later run with the same session ID.
    if (l.resource.startsWith("agents/")) {
      const old = history.find(h => h.resource === l.resource && h.session === l.session);
      if (old) old.resumed = true;
    }
    leases.set(l.resource, l);
    for (const f of foldersOf(l.resource)) (below.get(f) || below.set(f, new Set()).get(f)).add(l.resource);
  };
  const alive = (l) => (l && l.expires > now() ? l : (l && drop(l.resource), null));
  for (const l of initial.leases || []) if (l.expires > now()) add({ ...l });
  const days = Number.isInteger(handoffRetentionDays) && handoffRetentionDays > 0 && handoffRetentionDays <= 36500 ? handoffRetentionDays : 30;
  const retention = days * 86400000;
  let cleanup = initial.handoff_cleanup, nextExpiry = Infinity;
  let pendingCleanup = false;
  function appendNote(resource, note) {
    if (!handoffs.has(resource)) handoffs.set(resource, []);
    handoffs.get(resource).push(note);
    nextExpiry = Math.min(nextExpiry, note.created + retention);
  }
  // The old snapshot already used [resource, note] pairs. Keep that shape,
  // allowing repeated resources, and give undated notes a full retention period.
  for (const [resource, h] of initial.handoffs || []) {
    appendNote(resource, { ...h, id: h.id || crypto.randomUUID(), created: h.created ?? now() });
    if (!h.id || h.created == null) pendingCleanup = true;
  }
  function expireNotes() {
    const at = now();
    if (at < nextExpiry) return;
    let count = 0;
    nextExpiry = Infinity;
    for (const [key, queue] of handoffs) {
      const kept = queue.filter(h => h.created + retention > at);
      count += queue.length - kept.length;
      if (kept.length) handoffs.set(key, kept);
      else handoffs.delete(key);
      for (const h of kept) nextExpiry = Math.min(nextExpiry, h.created + retention);
    }
    if (count) {
      cleanup = { at, count, total: (cleanup?.total || 0) + count, days };
      pendingCleanup = true;
      changed(null);
    }
  }
  // Validate before touching either the lease or the queue. A release by
  // ID alone (administrative cleanup) is never a receipt.
  function finishNotes(resource, lease, leaseID, ack, note) {
    expireNotes();
    const queue = handoffs.get(resource) || [];
    const index = ack == null ? -1 : queue.findIndex(h => h.id === ack);
    if (ack != null && (!leaseID || lease?.id !== leaseID || lease.handoff_id !== ack || index < 0)) {
      return [409, "Handoff receipt does not match the live offer"];
    }
    if (note && queue.length - Number(index >= 0) >= 64) return [409, "Handoff queue is full"];
    if (index >= 0) queue.splice(index, 1);
    if (!queue.length) handoffs.delete(resource);
    if (note) appendNote(resource, note);
  }
  const exited = l => l.resource.startsWith("agents/") && l.status?.state === "working" && l.pid > 0 && !isProcessAlive(l.pid);
  const hostname = os.hostname().toLowerCase();
  // Only the live presence lease can name a holder. A file's own status,
  // intent, synced presence and released session history are not evidence.
  const shortLabel = text => typeof text === "string" && text.length <= 64 &&
    !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text) ? text.trim() : "";
  function holderOf(session, at, withMachine = true) {
    const agent = leases.get("agents/" + session);
    if (!agent || agent.session !== session || agent.expires <= at || exited(agent)) return "Local agent";
    const tool = shortLabel(agent.status?.tool);
    if (!tool) return "Local agent";
    const host = withMachine && shortLabel(agent.status?.machine);
    return host && host !== machine && host.toLowerCase() !== hostname ? tool + " on " + host : tool;
  }
  // A read-only ticket must never trigger live(), cleanup or a snapshot write.
  const boardClaims = () => {
    const at = now();
    const rows = [...leases.values()].filter(l => l.expires > at && !exited(l));
    return rows.map(({ resource, session, expires }) => ({
      resource, session_id: session, holder: holderOf(session, at, false), expires_at: iso(expires),
    }));
  };
  const live = () => {
    for (const l of [...leases.values()]) {
      if (exited(l)) {
        const at = now();
        const status = { ...l.status, state: "crashed", event_at_ms: at, state_since: iso(at), waiting_reason: null,
          summary: l.status.summary || "Agent process exited unexpectedly." };
        history = [...history.filter((item) => item.resource !== l.resource), { lease_id: l.id, resource: l.resource, session: l.session,
          since: iso(l.created), released_at: iso(at), repo_id: l.repo_id || "", sync_mode: syncMode,
          intent: shareIntents ? `crashed` : "crashed", status: shareIntents ? status : lifecycleStatus(status) }].slice(-500);
        drop(l.resource);
        changed(l.session);
        continue;
      }
      alive(l);
    }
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
    ...(l.parent_session ? { parent_session: l.parent_session } : {}),
    // An agent writes its own status here: it can't vouch for its trust level (ADR 0055).
    ...(l.status ? { status: (({ trust, ...rest }) => rest)(l.status) } : {}),
  });

  const presenceClaim = (p) => ({
    agent: p.machine, machine: p.machine, resource: p.resource, reason: p.intent, session_id: p.session,
    ...(p.parent_session ? { parent_session: p.parent_session } : {}),
    created_at: p.since, heartbeat_at: p.updated_at, repo_id: p.repo_id || "", sync_mode: p.sync_mode || "batch",
    ...(p.status ? { status: p.status } : {}),
  });

  // The lease map already replaces agents/<session> in place. Retire only
  // superseded copies in the synced presence cache, including late replies.
  function retireCheckouts() {
    if (!remote.presence.length) return;
    const at = now();
    const local = [...leases.values()].filter(l => l.resource.startsWith("agents/") && l.expires > at).map(asClaim);
    // A sync arriving after SessionEnd must not revive a previous checkout.
    for (const h of history) {
      if (!h.resumed) local.push({ resource: h.resource, session_id: h.session, status: h.status, heartbeat_at: h.released_at, released_at: h.released_at });
    }
    const peers = remote.presence.map(presenceClaim);
    const stale = supersededCheckouts([...local, ...peers], at);
    if (stale.size) remote.presence = remote.presence.filter((_, i) => !stale.has(peers[i]));
  }

  function staleAgent(resource, session, status, lease) {
    if (!resource.startsWith("agents/") || !status) return false;
    const prior = lease || history.find((h) => h.resource === resource && h.session === session);
    return staleStatus(prior?.status, status);
  }

  function claim({ resource, hook_probe: hookProbe = false, repo_id: repoID = "", parent_session: parentSession = "", intent = "", status = null, process_pid: pid = 0, hook_parent_pid: parent, session_id: session = "default", ttl_seconds: ttl = 900 }) {
    resource = normalize(resource);
    if (!resource) return [400, "resource is required"];
    const t = now();
    const held = blocking(resource, session);
    if (held) {
      // A hook probe may still go ahead in a different checkout. The
      // hook reports its own waits, including when it starts polling.
      if (!hookProbe && !/^(agents|plans)\//.test(resource)) {
        addEvents({ events: [{ session, tool: "claim", outcome: "deny", resource, holder: held.session, repo_id: repoID }] });
      }
      return [200, {
        granted: false, holder: holderOf(held.session, t), holder_session: held.session, intent: held.intent, expires_at: iso(held.expires),
        ...(held.resource !== resource ? { holder_resource: held.resource } : {}),
      }];
    }
    const expires = t + Math.max(1, Math.min(Number(ttl) || 900, 7200)) * 1000;
    let l = alive(leases.get(resource));
    const fresh = !l;
    // A delayed tool must not renew a lease, replace its label or revive history.
    if (resource === "agents/" + session) status = currentStatus(status);
    if (staleAgent(resource, session, status, l)) return [200, { granted: true, ignored: true }];
    if (l) Object.assign(l, { expires, heartbeat: t, intent: intent || l.intent, status: status || l.status || null, pid: Number(pid) || l.pid || 0, repo_id: repoID || l.repo_id || "", parent_session: parentSession || l.parent_session || "" });
    else add((l = { id: crypto.randomUUID(), resource, session, intent, status, pid: Number(pid) || 0, repo_id: repoID, parent_session: parentSession, created: t, heartbeat: t, expires }));
    // A hook may be a child of a short-lived shell or conflict worker. Only
    // trust its parent after separate events have observed the same process.
    if (parent !== undefined && !pid && resource.startsWith("agents/")) {
      const candidate = Number.isSafeInteger(parent) && parent > 1 ? parent : 0;
      if (l.parentCandidate !== candidate) {
        l.parentCandidate = candidate;
        l.parentSince = t;
        l.pid = 0;
      } else if (t - l.parentSince >= 1000) l.pid = candidate;
    }
    if (resource === "agents/" + session && status) retireCheckouts();
    if (fresh || intent || status) changed(session);
    const out = { granted: true, lease_id: l.id, expires_at: iso(expires) };
    expireNotes();
    const h = fresh && handoffs.get(resource)?.find(note => note.from !== session);
    if (h) {
      l.handoff_id = h.id;
      Object.assign(out, { handoff_summary: h.summary, handoff_from: h.from, handoff_id: h.id });
    }
    // Other machines are advisory: their checkouts only meet at merge time.
    const elsewhere = remote.presence.filter((p) =>
      p.session !== session && (!l.repo_id || p.repo_id === l.repo_id) && overlaps(p.resource, resource));
    if (elsewhere.length) out.elsewhere = elsewhere.map((p) => ({ holder_session: p.session, resource: p.resource, intent: p.intent, machine: p.machine }));
    return [200, out];
  }

  function release({ resource, session_id: session = "default", lease_id: leaseID, handoff_ack: ack, status }) {
    // `memro release` frees a stuck file by the lease ID that /active listed, as the cloud does.
    const byID = leaseID && !resource && live().find((l) => l.id === leaseID);
    if (byID) ({ resource, session } = byID);
    resource = normalize(resource);
    const l = alive(leases.get(resource));
    // Landing a branch supplies both forms. A delayed cleanup must not drop
    // a replacement lease, even if the same session reclaimed the resource.
    if (!l || l.session !== session || (leaseID != null && l.id !== leaseID)) {
      return [404, "Active lease not found or not owned by caller"];
    }
    if (status === "completed" && ack != null) {
      if (byID) return [409, "Handoff receipt requires a resource"];
      const error = finishNotes(resource, l, leaseID, ack);
      if (error) return error;
    }
    if (resource.startsWith("agents/") && l.status && ["finished", "stopped", "crashed"].includes(l.status.state)) {
      history = [...history.filter((item) => item.resource !== resource), {
        lease_id: l.id, resource, session: l.session, since: iso(l.created), released_at: iso(now()), repo_id: l.repo_id || "", sync_mode: syncMode,
        intent: shareIntents ? l.intent : l.status.state,
        status: shareIntents ? l.status : lifecycleStatus(l.status),
      }].slice(-500);
    }
    drop(resource);
    changed(session);
    return [200, { released: true, resource }];
  }

  function handoff({ resource, session_id: session = "default", lease_id: leaseID, handoff_ack: ack, summary = "" }) {
    resource = normalize(resource);
    if (!resource) return [400, "resource is required"];
    const l = alive(leases.get(resource));
    // An explicit ID identifies one grant. Only a resource-only handoff
    // can leave a note without a live lease (intent-only work).
    if (leaseID !== undefined && (!l || l.id !== leaseID || l.session !== session)) {
      return [404, "Active lease not found or not owned by caller"];
    }
    if (l && l.session !== session) return [409, "Resource is held by another agent or session"];
    const error = finishNotes(resource, l, leaseID, ack, { summary, from: session, id: crypto.randomUUID(), created: now() });
    if (error) return error;
    drop(resource);
    changed(session);
    return [200, { handed_off: true, resource }];
  }

  function active({ session_id: reader } = {}) {
    expireNotes();
    trimHistory();
    const at = now();
    const local = live().map((l) => ({ ...asClaim(l), holder: holderOf(l.session, at), repo_id: l.repo_id || "", sync_mode: syncMode }));
    const finished = history.filter(h => !h.resumed).map((h) => ({ lease_id: h.lease_id, agent: "local", resource: h.resource, reason: h.intent, session_id: h.session,
      created_at: h.since, heartbeat_at: h.released_at, released_at: h.released_at, repo_id: h.repo_id, sync_mode: h.sync_mode, status: h.status }));
    const others = remote.presence.map(presenceClaim);
    localIntents = localIntents.filter((m) => Date.parse(m.expires_at) > now());
    const intents = [...remote.intents, ...localIntents].map(m => {
      if (!m.receipt_requested && !m.received_at) return m;
      if (typeof reader === "string" && reader && (reader === m.session_id || m.resource === "inbox/" + reader)) return m;
      const { receipt_requested, received_at, ...visible } = m;
      return visible;
    });
    return [200, { ...(cleanup && { handoff_cleanup: cleanup }), claims: [...local, ...finished, ...others], intents }];
  }

  function addEvents({ events: list = [] }) {
    if (!Array.isArray(list) || !list.length) return [400, "events must hold 1 to 50 events"];
    events = [...events, ...list.slice(0, 50)].slice(-MAX_EVENTS);
    changed(null);
    return [204, null];
  }

  /** The batch for the cloud, and what to do with its answer. */
  // An agent's lease lasts as long as its run, so the lease ID names the run
  // and its generation. Prompting a run that ended finds no match (ADR 0050).
  const runCard = (l, owner) => ({ agent_id: owner.agent_id, owner_id: owner.owner_id, run_id: l.id, generation: l.id, session_id: l.session,
    ...(shareIntents && l.status.attempt_id ? { attempt_id: l.status.attempt_id } : {}) });
  const isRun = (l) => l.resource === "agents/" + l.session && l.status?.state && !["finished", "stopped", "crashed"].includes(l.status.state);

  /** This machine's live runs, as the remote command runner checks them. */
  function controllableRuns(machine, owner) {
    return live().filter(isRun).map((l) => ({ ...runCard(l, owner), machine_id: machine, state: l.status.state, repo: l.status.repo,
      workspace: l.status.workspace, request_id: l.status.request_id, action_digest: l.status.action_digest, session_name: l.intent.match(/\[herdr (\S+) \S+\]/)?.[1] }));
  }

  /** `owner` is set only while this machine accepts remote prompts. */
  function syncPayload(machine, owner = null) {
    trimHistory();
    const changed = dirty;
    const sentRevision = revision;
    const sent = events;
    let eventsDiscarded = false;
    const liveLeases = live();
    const projectIDs = [...new Set([
      ...liveLeases.map((lease) => lease.repo_id),
      ...history.map((item) => item.repo_id),
      ...sent.map((event) => event.repo_id),
    ].filter(Boolean))].slice(0, 100);
    const payload = {
      machine_id: machine,
      host: os.hostname(), // tasks are pinned by hostname (#544)
      changed,
      project_ids: projectIDs,
      leases: liveLeases.map((l) => ({
        resource: l.resource, session: l.session, since: iso(l.created),
        repo_id: l.repo_id || "", sync_mode: syncMode, ...(l.parent_session ? { parent_session: l.parent_session } : {}),
        intent: shareIntents ? l.intent : (l.resource.startsWith("agents/") && l.status ? l.status.state : (l.intent.match(TAGS)?.[0] || "").trim()),
        ...(l.status ? { status: { ...(shareIntents ? l.status : lifecycleStatus(l.status)), ...(owner && isRun(l) ? runCard(l, owner) : {}) } } : {}),
      })),
      history: history.map((h) => ({ resource: h.resource, session: h.session, since: h.since, intent: shareIntents ? h.intent : h.status?.state,
        repo_id: h.repo_id, sync_mode: syncMode, status: shareIntents || !h.status ? h.status : lifecycleStatus(h.status) })),
      events: sent.slice(0, 200),
    };
    return {
      payload,
      discardEvents(count = payload.events.length) {
        events = events.slice(Math.max(0, count));
        eventsDiscarded = true;
      },
      done(answer) {
        if (!eventsDiscarded) events = events.slice(payload.events.length);
        if (changed && sentRevision === revision) dirty = false;
        const before = agentsFingerprint(remote.presence);
        onMessages(answer?.intents || []);
        remote = { presence: answer?.presence || [], intents: answer?.intents || [], project_repo_ids: answer?.project_repo_ids || [] };
        retireCheckouts();
        // Another machine's agent (a teammate's too) changed its files or state: rescan this machine's agents against it.
        if (agentsFingerprint(remote.presence) !== before) onChange(undefined);
      },
    };
  }

  function intent({ resource, intent: text, session_id: from = "", ttl_seconds: ttl = 7200, receipt_requested }) {
    if (typeof resource !== "string" || !resource || typeof text !== "string" || !text.trim()) return [400, "resource and intent are required"];
    const at = now();
    const message = { id: crypto.randomUUID(), resource, intent: text.slice(0, 2000), session_id: String(from).slice(0, 200),
      created_at: new Date(at).toISOString(), expires_at: new Date(at + Math.min(Math.max(Number(ttl) || 7200, 60), 86400) * 1000).toISOString() };
    if (receipt_requested === true) {
      if (!resource.startsWith("inbox/") || resource === "inbox/") return [400, "Receipts require an inbox message"];
      // A receipt for a truncated prefix could confirm the wrong message.
      if (text.length > 2000 || String(from).length > 200) return [400, "Tracked message or sender too long"];
      message.receipt_requested = true;
      // Match the hosted ten-minute agent retry window. A person can answer
      // two different prompts with the same words, so never merge their sends.
      if (typeof from === "string" && from.trim() && from !== "user") {
        const prior = localIntents.find(m => m.receipt_requested && m.session_id === from &&
          m.resource === resource && m.intent === text && Date.parse(m.expires_at) > at &&
          Date.parse(m.created_at) > at - 10 * 60 * 1000);
        if (prior) {
          if (prior.expires_at < message.expires_at) prior.expires_at = message.expires_at;
          return [200, prior];
        }
      }
    }
    localIntents = [...localIntents, message].slice(-500);
    return [200, message];
  }

  const routes = {
    "POST /coordination/intent": intent,
    "POST /coordination/message-receipts": ({ ids, session_id }) => {
      if (typeof session_id !== "string" || !session_id.trim() || !Array.isArray(ids) || !ids.length ||
          ids.length > 50 || ids.some(id => typeof id !== "string" ||
            !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))) return [400, "Invalid receipt"];
      const at = now();
      for (const m of localIntents) {
        if (m.resource === "inbox/" + session_id && m.receipt_requested && !m.received_at &&
            Date.parse(m.expires_at) > at && ids.includes(m.id)) m.received_at = iso(at);
      }
      return [200, {}];
    },
    "POST /coordination/claim": claim,
    "POST /coordination/release": release,
    "POST /coordination/handoff": handoff,
    "GET /coordination/active": active,
    "POST /coordination/events": addEvents,
  };
  /** Take over a claim this machine made in the cloud while the coordinator was down. */
  function adopt({ resource, session, intent = "", expires, status, repo_id }) {
    resource = normalize(resource);
    if (!resource || expires <= now() || blocking(resource, session) || alive(leases.get(resource))) return false;
    if (staleAgent(resource, session, status)) return false;
    add({ id: crypto.randomUUID(), resource, session, intent, status, repo_id, created: now(), heartbeat: now(), expires });
    if (resource === "agents/" + session) retireCheckouts();
    changed(session);
    return true;
  }

  function endSession(session, observed) {
    // A terminal probe awaited a process outside the coordinator. Only
    // complete the exact local lease and heartbeat that it observed.
    const current = alive(leases.get(observed.resource));
    if (!current || observed.machine || current.id !== observed.lease_id || current.session !== session ||
        iso(current.heartbeat) !== observed.heartbeat_at || observed.resource !== "agents/" + session) return;
    const at = now();
    const status = { ...current.status, state: "finished", event_at_ms: at, state_since: iso(at), ended_how: "terminal closed" };
    const [, result] = claim({ resource: observed.resource, session_id: session, repo_id: current.repo_id || "",
      intent: "finished · terminal closed", status, ttl_seconds: 7200 });
    if (!result.granted || result.ignored) return;
    for (const held of live()) {
      if (held.session === session && !held.resource.startsWith("agents/")) {
        release({ resource: held.resource, session_id: session });
      }
    }
  }

  const snapshot = () => {
    trimHistory();
    const notes = [...handoffs].flatMap(([r, queue]) => queue.map(h => [r, h]));
    return { leases: live(), history, handoffs: notes, ...(cleanup && { handoff_cleanup: cleanup }), events: events.slice() };
  };
  const setSyncMode = (mode) => {
    if (mode !== "fast" && mode !== "batch") return;
    if (mode === syncMode) return;
    syncMode = mode;
    changed(null);
  };
  return { routes, boardClaims, pendingCleanup: () => pendingCleanup, saved: () => { pendingCleanup = false; },
    syncPayload, controllableRuns, adopt, endSession, snapshot, isDirty: () => dirty || events.length > 0, setSyncMode, syncMode: () => syncMode,
    projectRepoIDs: () => remote.project_repo_ids || [] };
}

/** Fast sync is based on repository identity, never checkout path. A peer
 * disappearing starts a five minute grace period before returning to batch. */
export function createSyncModeController({ now = () => Date.now() } = {}) {
  let lastPeerAt = null;
  function observe(presence = [], leases = [], machine = "") {
    const repos = new Set(leases.map((lease) => lease.repo_id).filter(Boolean));
    if (presence.some((peer) => peer.machine !== machine && peer.repo_id && repos.has(peer.repo_id))) lastPeerAt = now();
    return mode();
  }
  function mode() {
    return lastPeerAt !== null && now() - lastPeerAt < FAST_GRACE_MS ? "fast" : "batch";
  }
  return { observe, mode, peerSeenAt: () => lastPeerAt };
}

// Only the standalone installed coordinator replaces itself. A supervisor
// embedding serve() owns its own lifecycle.
export function restartCoordinator(port) {
  const script = fileURLToPath(new URL("./memro-local.mjs", import.meta.url));
  const child = spawn(process.execPath, [script], { cwd: path.dirname(script), detached: true, stdio: "ignore",
    env: { ...process.env, MEMRO_LOCAL_PORT: String(port) } });
  child.on("error", () => {}); // the next hook can also start the coordinator
  child.unref();
  return child;
}

/** Run the coordinator: listen on 127.0.0.1, sync to Memro. Resolves once listening. */
export async function serve(options = {}) {
  // A cloud coordinator has no local notes. Keeping a SQLite handle open
  // there prevents removal of a disconnected profile on Windows.
  const cloud = options.cloud === undefined ? cloudConfig() : options.cloud;
  const unlock = cloud ? () => {} : acquireWriter(path.dirname(localFile()));
  try {
    if (readLocal().engine === "blood") {
      if (cloud || !options.fallback) throw Error("Fast mode is enabled. Run memro local off first.");
      // No competing coordinator can publish settings while we own the lock.
      writeLocal({ engine: undefined, pid: undefined });
    }
    return await serveLocked(unlock, { ...options, cloud });
  } catch (error) {
    unlock();
    throw error;
  }
}

async function serveLocked(unlock, { port = DEFAULT_PORT, cloud = cloudConfig(), loadCloud = cloudConfig, fetchImpl = fetch, restart = null, onHomeGone = null,
  onSyncReject = (message) => console.warn("memro local: " + message), startRunner = startRemoteRunner, startMessageWakeWorker = createMessageWakeWorker() } = {}) {
  const settings = readLocal();
  const runningHook = readHookVersion();
  const token = settings.token || crypto.randomBytes(24).toString("hex");
  const machine = settings.machine_id || crypto.randomUUID();
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(stateFile(), "utf8")); } catch { /* first start */ }
  let saveTimer = null;
  let conflictMonitor = null;
  // Even a later, debounced event snapshot replaces the whole file. Flush
  // every replacement so it cannot weaken a previously confirmed lease.
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    const file = stateFile();
    const tmp = file + ".tmp-" + process.pid;
    try {
      const fd = fs.openSync(tmp, "w", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(c.snapshot()));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      if (process.platform !== "win32") {
        const dir = fs.openSync(path.dirname(file), "r");
        try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
      }
      c.saved();
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* not created, or already renamed */ }
      return false;
    }
  };
  const feed = runtimeFeed(() => c.routes["GET /coordination/active"]({})[1].claims);
  const pendingMessageWakes = new Map();
  const settledMessageWakes = new Map();
  let messageWakeBusy = false;
  const c = createCoordinator({
    machine,
    shareIntents: settings.share_intents !== false,
    initial: saved,
    handoffRetentionDays: settings.handoff_retention_days,
    onChange: (session) => {
      saveTimer ||= setTimeout(save, 200);
      if (session !== null) {
        conflictMonitor?.changed({ session });
        feed.changed();
      }
    },
    onMessages: function queueWakes(intents) {
      const runs = c.controllableRuns(machine, {});
      const localSessions = new Set(runs.map((run) => run.session_id));
      const currentIDs = new Set(intents.map((item) => item.id).filter(Boolean));
      for (const item of intents) {
        const target = /^inbox\/(.+)$/.exec(String(item.resource || ""))?.[1];
        if (target && localSessions.has(target) && item.id && !settledMessageWakes.has(item.id)) pendingMessageWakes.set(item.id, item);
      }
      const seenBySession = new Map();
      for (const [id, item] of pendingMessageWakes) {
        const target = /^inbox\/(.+)$/.exec(String(item.resource || ""))?.[1];
        if (!currentIDs.has(id) || !localSessions.has(target)) {
          pendingMessageWakes.delete(id);
          continue;
        }
        if (!seenBySession.has(target)) seenBySession.set(target, new Set(readSeen(target)));
        if (seenBySession.get(target).has(id)) pendingMessageWakes.delete(id);
      }
      if (messageWakeBusy || !pendingMessageWakes.size || closing) return;
      const pending = [...pendingMessageWakes.values()];
      const idleTargets = new Set(messageWakeTargets(pending, runs, seenBySession).map((run) => run.session_id));
      const candidateIntents = pending.filter((item) => idleTargets.has(/^inbox\/(.+)$/.exec(String(item.resource || ""))?.[1]));
      if (!candidateIntents.length) return;
      messageWakeBusy = true;
      void startMessageWakeWorker({ intents: candidateIntents, runs, local: { url: `http://127.0.0.1:${boundPort}`, token } }).then((outcomes) => {
        const byID = new Map((Array.isArray(outcomes) ? outcomes : []).map((outcome) => [outcome.id, outcome.status]));
        for (const item of candidateIntents) {
          const status = byID.get(item.id) || "unknown";
          pendingMessageWakes.delete(item.id);
          if (!["not-issued", "rejected"].includes(status)) settledMessageWakes.set(item.id, status);
        }
      }).catch(() => {
        for (const item of candidateIntents) {
          pendingMessageWakes.delete(item.id);
          settledMessageWakes.set(item.id, "unknown");
        }
      }).finally(() => {
        messageWakeBusy = false;
        // A second stream event can finish syncing while this worker runs.
        // Completed IDs are gone, so drain only the newly queued messages.
        if (pendingMessageWakes.size && !closing) queueWakes([...pendingMessageWakes.values()]);
      });
    },
  });
  const syncMode = createSyncModeController();
  let lastSync = { status: null, reason: "no cloud sync attempted yet" };

  let openRequests = 0;
  let pendingRestart = false;
  // connect can switch the key or team while this runs (#456): it kept syncing
  // with the old key, so the machine's agents vanished from the new team's board.
  const credsFile = path.join(memroHome(), ".memro", "credentials.json");
  const credsStamp = () => { try { return fs.statSync(credsFile).mtimeMs; } catch { return 0; } };
  let credsSeen = credsStamp();
  let keyChanged = false;
  // Offline only: with an account, memory lives in the cloud.
  const memory = cloud ? null : createLocalMemory();
  const offlineRoutes = memory ? {
    "POST /context": memory.context,
    "POST /memory": memory.remember, "GET /search": memory.search,
    "POST /coordination/migration": body => migrationRequest(path.dirname(localFile()), body),
  } : {};
  const board = memory && dashboard({ token, machine, memory, boardClaims: c.boardClaims });
  const server = http.createServer(async (req, res) => {
    // A watch must not keep the old coordinator alive across an account change.
    const watch = req.method === "GET" && req.url === "/coordination/runtime/stream";
    if (!watch) openRequests++;
    res.once("close", () => {
      if (!watch) openRequests--;
      if (pendingRestart) checkForUpdate();
    });
    const send = (code, body) => {
      res.writeHead(code, { "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8" });
      res.end(body == null ? "" : typeof body === "string" ? body : JSON.stringify(body));
    };
    if (board && (req.url === "/dashboard" || req.url.startsWith("/dashboard/"))) {
      try { return await board(req, res, send); }
      catch (err) { return send(err instanceof SyntaxError ? 400 : 503, "Dashboard unavailable"); }
    }
    const url = new URL(req.url, "http://127.0.0.1");
    // The proof shows the hook it reached this coordinator (it holds the token),
    // not something else that took the port after it stopped.
    if (url.pathname === "/health") {
      const nonce = url.searchParams.get("nonce") || "";
      return send(200, {
        ok: true, pid: process.pid, machine_id: machine, offline_only: !cloud,
        ...(memory && { memory_max_chars: memoryMaxChars, local_embeddings: memory.supportsEmbeddings, distinct_search: true, save_ids: true }),
        ...(nonce ? { proof: crypto.createHmac("sha256", token).update(nonce).digest("hex") } : {}),
      });
    }
    if (req.method === "GET" && url.pathname === "/coordination/status" && req.headers.authorization === "Bearer " + token) {
      return send(200, { mode: c.syncMode(), machine_id: machine, last_peer_at: syncMode.peerSeenAt(), last_sync: lastSync });
    }
    // Only the hooks (which read the token from local.json) may call it, not web pages.
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, "Missing or wrong local token");
    if (watch) return feed.subscribe(res);
    if (req.method === "POST" && url.pathname === "/coordination/conflicts/changed") {
      let session = "";
      let raw = "";
      for await (const chunk of req) raw += chunk;
      try { session = String(JSON.parse(raw).session_id || ""); } catch { /* an old hook sends no session: scan everyone */ }
      conflictMonitor?.changed({ session });
      return send(200, { accepted: true });
    }
    const route = c.routes[`${req.method} ${url.pathname}`] || offlineRoutes[`${req.method} ${url.pathname}`];
    if (!route) return send(404, "Not served by the local coordinator");
    let body = {};
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, "Invalid JSON body"); }
    }
    try {
      if (req.method === "GET") body = Object.fromEntries(url.searchParams);
      if (url.pathname === "/coordination/active" || url.pathname === "/coordination/message-receipts") {
        const session = req.headers["x-session-id"];
        if (req.method === "POST" && (!body || typeof body !== "object" || Array.isArray(body) ||
            (body.session_id !== undefined && body.session_id !== session))) return send(400, "Invalid receipt session");
        body.session_id = session;
      }
      const [code, out] = await route(body);
      // A renewal can change the expiry without firing onChange. Check
      // the actual reply, not the debounce timer. Denied and stale probes
      // made no promise and should stay off the synchronous write path.
      const fileChange = out?.released || out?.handed_off || (out?.granted && out.lease_id);
      if (code === 200 && url.pathname !== "/coordination/migration" && (c.pendingCleanup() || fileChange) && !save()) {
        return send(503, { message: "Could not confirm local coordination state. Check disk space and active holds before retrying." });
      }
      send(code, out);
    } catch {
      send(500, "Local operation failed. Check available disk space and permissions.");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    // A large backlog: a burst of hooks connecting at once must queue, not be refused.
    server.listen({ port, host: "127.0.0.1", backlog: 4096 }, resolve);
  });
  const boundPort = server.address().port;
  writeLocal({ port: boundPort, token, machine_id: machine, pid: process.pid, coordinator_hook: runningHook });
  conflictMonitor = startConflictMonitor({
    getClaims: () => c.routes["GET /coordination/active"]({})[1].claims,
    cloud,
    fetchImpl,
    endSession: c.endSession,
    setConflicts(session, conflicts) {
      if (closing) return;
      persistConflicts(session, conflicts);
      const claims = c.routes["GET /coordination/active"]({})[1].claims;
      const current = claims.find((item) => item.session_id === session && item.resource === `agents/${session}`);
      if (!current) return;
      const savedStatus = readState(session);
      const status = { ...(current.status || {}), conflicts: savedStatus.conflicts || [], waiting_reason: savedStatus.waiting_reason || null };
      if (JSON.stringify(status) === JSON.stringify(current.status || {})) return;
      c.routes["POST /coordination/claim"]({ resource: current.resource, session_id: session, repo_id: current.repo_id,
        intent: current.reason, status, ttl_seconds: 7200 });
    },
  });

  let last = 0;
  let retryAt = 0;
  let retryDelay = SYNC_FAST_MS;
  let offline = Array.isArray(saved.leases) && saved.leases.length > 0;
  let inFlight = false;
  // Remote prompts are off until this machine's user turns them on. The owner
  // comes from the server, for the same key that signs and pulls commands.
  let owner = null;
  let runnerDue = true; // once at start: a command may have been cut off
  let runnerRetryAt = 0;
  let runnerBusy = false;
  const findOwner = async () => {
    try {
      const res = await fetchImpl(`${cloud.api}/auth/whoami`, { headers: { Authorization: `Bearer ${cloud.apiKey}` }, signal: AbortSignal.timeout(5000) });
      const who = res.ok ? await res.json() : null;
      if (who?.auth === "api_key" && who.agent_id && who.user_id) owner = { agent_id: who.agent_id, owner_id: who.user_id };
    } catch { /* offline: ask again before the next sync */ }
  };
  const runCommands = async () => {
    if (!owner || !runnerDue || runnerBusy || closing || Date.now() < runnerRetryAt) return;
    runnerBusy = true;
    runnerDue = false;
    const ok = await startRunner({ api: cloud.api, key: cloud.apiKey, machineId: machine, runs: c.controllableRuns(machine, owner) });
    if (!ok) {
      runnerDue = true;
      runnerRetryAt = Date.now() + SYNC_IDLE_MS;
    }
    runnerBusy = false;
  };
  // Agents that were already idle when a task was assigned to them (#311).
  let wakeBusy = false;
  let tasksReadyAt = null;
  let taskWakeAt = 0;
  const wakeAgents = async () => {
    if (!cloud || closing || wakeBusy || !startsTasks()) return;
    const runs = c.controllableRuns(machine, {}).filter((run) => idleSession(run.state) && run.workspace?.verified === true);
    if (!runs.length) return;
    wakeBusy = true;
    await startRunner({ api: cloud.api, key: cloud.apiKey, local: { url: `http://127.0.0.1:${boundPort}`, token }, runs }, "./task-pickup.js");
    wakeBusy = false;
  };
  let forcePending = false;
  let closing = false;
  let stream = null;
  const tick = async (force = false) => {
    forcePending ||= force;
    if (closing || inFlight || !cloud) return;
    const now = Date.now();
    const mode = syncMode.mode();
    c.setSyncMode(mode);
    if (now < retryAt) return;
    const minimum = mode === "fast" ? SYNC_FAST_MS : SYNC_EVERY_MS;
    if (!forcePending && !c.isDirty() && now - last < SYNC_IDLE_MS) return;
    if (!forcePending && c.isDirty() && last && now - last < minimum) return;
    forcePending = false;
    inFlight = true;
    if (settings.remote_control === true && !owner) await findOwner();
    const { payload, done, discardEvents } = c.syncPayload(machine, owner);
    payload.sync_mode = mode;
    payload.reconnected = offline;
    let rejectedEventsStatus = null;
    try {
      const requestSync = (body) => fetchImpl(`${cloud.api}/coordination/sync`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cloud.apiKey}`, "Content-Type": "application/json; charset=utf-8", "X-Session-Id": `local:${machine}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      let res = await requestSync(payload);
      const shouldRetryWithoutEvents = !res.ok && res.status >= 400 && res.status < 500 && payload.events.length > 0;
      if (shouldRetryWithoutEvents) {
        rejectedEventsStatus = res.status;
        discardEvents(payload.events.length);
        onSyncReject(`sync HTTP ${res.status} rejected its event batch; retrying once without events`);
        res = await requestSync({ ...payload, events: [] });
      }
      if (res.ok) {
        const answer = await res.json();
        done(answer);
        if (answer?.commands_queued) runnerDue = true;
        void runCommands();
        // A ready task waits for an agent here: start it now, not at the next timed check (#544).
        // shortcut: retried every few seconds while it waits, since only the pickup knows whether a run took it.
        if (answer?.tasks_ready_at && (answer.tasks_ready_at !== tasksReadyAt || Date.now() - taskWakeAt >= TASK_RETRY_MS) && !wakeBusy) {
          tasksReadyAt = answer.tasks_ready_at;
          taskWakeAt = Date.now();
          void wakeAgents();
        }
        lastSync = { status: res.status, reason: rejectedEventsStatus == null ? "" : `events were rejected with HTTP ${rejectedEventsStatus}; retry without events succeeded` };
        offline = false;
        last = Date.now();
        retryAt = 0;
        retryDelay = SYNC_FAST_MS;
        const nextMode = syncMode.observe(answer?.presence || [], c.snapshot().leases, machine);
        c.setSyncMode(nextMode);
        ensureStream(nextMode);
      } else {
        lastSync = { status: res.status, reason: rejectedEventsStatus == null
          ? "sync request was rejected"
          : `events were rejected with HTTP ${rejectedEventsStatus}; retry without events returned HTTP ${res.status}` };
        offline = true;
        retryAt = Date.now() + retryDelay;
        retryDelay = Math.min(SYNC_IDLE_MS, retryDelay * 2);
      }
    } catch (err) {
      lastSync = rejectedEventsStatus == null
        ? { status: null, reason: `sync request failed (${err?.name || "network error"})` }
        : { status: rejectedEventsStatus, reason: `events rejected; retry without events failed (${err?.name || "network error"})` };
      offline = true;
      retryAt = Date.now() + retryDelay;
      retryDelay = Math.min(SYNC_IDLE_MS, retryDelay * 2);
      // Offline: keep working locally and retain the queued batch.
    }
    finally {
      inFlight = false;
      if (pendingRestart) checkForUpdate();
      if (forcePending && !closing) tick(true);
    }
  };
  // A sender need not share a checkout with the recipient. Keep one team
  // stream open while local agents are present, including during batch sync.
  // A change of scope starts a fresh cursor and a catch-up sync on ready.
  function ensureStream(mode) {
    const wanted = mode === "fast" || c.controllableRuns(machine, {}).length > 0;
    // The server rejects the whole subscription above 100 projects.
    // Keep the team stream live and poll any overflow with regular sync.
    const repos = [...new Set(c.projectRepoIDs())].sort().slice(0, 100);
    const key = JSON.stringify(repos);
    if (wanted && stream?.key === key) return;
    stream?.controller.abort();
    stream = null;
    if (!wanted || closing || !cloud) return;
    stream = { key, controller: new AbortController() };
    void streamChanges(repos, stream.controller.signal);
  }

  async function streamChanges(repos, signal) {
    const query = new URLSearchParams({ machine_id: machine });
    for (const id of repos) query.append("repo_ids", id);
    const backoff = createStreamRetryBackoff();
    let cursor;
    while (!signal.aborted) {
      try {
        const headers = { Authorization: "Bearer " + cloud.apiKey, Accept: "text/event-stream", "X-Session-Id": "local:" + machine };
        if (cursor) headers["Last-Event-ID"] = cursor;
        const response = await fetchImpl(`${cloud.api}/coordination/machines/stream?${query}`, { headers, signal });
        if (!response.ok || !response.body?.getReader) {
          await response.body?.cancel?.();
          throw new Error("stream unavailable");
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done || signal.aborted) break;
          pending += decoder.decode(chunk.value, { stream: true });
          pending = pending.replace(/\r\n/g, "\n");
          let boundary;
          while ((boundary = pending.indexOf("\n\n")) >= 0) {
            const lines = pending.slice(0, boundary).split("\n");
            pending = pending.slice(boundary + 2);
            const id = lines.find(line => line.startsWith("id: "))?.slice(4).trim();
            if (id) cursor = id;
            if (lines.includes("event: ready")) backoff.connected();
            if (lines.some(line => ["event: ready", "event: change", "event: coordination"].includes(line))) {
              let presence = false;
              try { presence = JSON.parse(lines.find(line => line.startsWith("data:"))?.slice(5) || "{}").kind === "presence"; }
              catch { /* older servers send an untyped invalidation */ }
              // Ordinary status echoes must not accelerate batch mode. Messages
              // and commands still wake immediately, even during another sync.
              void tick(!presence || syncMode.mode() === "fast");
            }
          }
        }
      } catch { /* polling continues during reconnect */ }
      if (signal.aborted) break;
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, backoff.failed());
        timer.unref?.();
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
  let updateTimer;
  let homeTimer;
  const timer = setInterval(() => tick(), SYNC_FAST_MS);
  timer.unref?.();
  const wakeTimer = setInterval(wakeAgents, TASK_CHECK_MS);
  wakeTimer.unref?.();
  function close(after) {
    if (closing) return;
    // Do not retire the only owner of queued events or leases on a failed save.
    if (!save() && after) return;
    closing = true;
    clearInterval(timer);
    clearInterval(wakeTimer);
    clearInterval(updateTimer);
    clearInterval(homeTimer);
    stream?.controller.abort();
    const drained = conflictMonitor.stop();
    startMessageWakeWorker.close?.();
    memory?.close();
    unlock();
    feed.close();
    server.close(after);
    server.closeIdleConnections?.();
    return drained;
  }
  function checkForUpdate() {
    if (!restart || closing) return;
    const desired = readHookVersion();
    const stamp = credsStamp();
    if (stamp !== credsSeen) { // re-read only when the file changes: the keychain lookup runs a process
      credsSeen = stamp;
      const next = loadCloud();
      keyChanged ||= (next?.api ?? null) !== (cloud?.api ?? null) || (next?.apiKey ?? null) !== (cloud?.apiKey ?? null);
    }
    pendingRestart = keyChanged || shouldReplaceHook(runningHook, desired);
    if (!pendingRestart || inFlight || openRequests || conflictMonitor.isRunning()) return;
    const current = readLocal();
    // Opting out of hook updates doesn't keep a key that's no longer saved.
    if (!current.enabled || (!keyChanged && !hookUpdatesEnabled(current)) || current.pid !== process.pid ||
        installingHooks(path.join(memroHome(), ".memro", "hooks"))) return;
    close(() => {
      const latest = readLocal();
      if (latest.enabled && (keyChanged || hookUpdatesEnabled(latest)) && latest.pid === process.pid) restart(boundPort);
    });
  }
  if (cloud) await adoptCloudClaims(cloud, c, fetchImpl, os.hostname(), save);
  if (restart) {
    updateTimer = setInterval(checkForUpdate, 1000);
    updateTimer.unref?.();
  }
  // A test's coordinator outlived its temporary MEMRO_HOME and kept running (#457):
  // with its home gone there is nothing to serve or save, so it exits.
  if (onHomeGone) {
    // local.json holds the only credentials for reaching this coordinator.
    // Its removal also lets Windows release SQLite before deleting the home.
    const registration = localFile();
    homeTimer = setInterval(() => {
      try { fs.statSync(registration); return; }
      catch (err) { if (err.code !== "ENOENT") return; }
      close();
      onHomeGone();
    }, 1000);
    homeTimer.unref?.();
  }
  tick();
  return { server, coordinator: c, port: boundPort, token, machine, tick, checkForUpdate, close: () => close() };
}

/** Run one command poll in its own process. Resolves to whether it finished with nothing left to report. */
export function startRemoteRunner(options, script = "./remote-runner.js") {
  return new Promise((resolve) => {
    try {
      const child = spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], { stdio: ["pipe", "ignore", "ignore"] });
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
      child.stdin.on("error", () => {}); // it exited early; close reports that
      child.stdin.end(JSON.stringify(options));
    } catch { resolve(false); }
  });
}

/** The checkout tag ("<folder>@<host>") on a claim's intent, as the hook writes it. */
const checkoutTag = (intent = "") =>
  [...((intent.match(TAGS)?.[0] || "").matchAll(/\[([^\]]+)\]/g))].map((m) => m[1]).find((t) => !/^(herdr|t3|orca) /.test(t)) || "";

/** While the coordinator was down, this machine's hooks claimed through the
 * cloud. Take those claims over and release the cloud copies, so each file is
 * held in one place. Claims are this machine's when their checkout is on this host. */
export async function adoptCloudClaims(cloud, c, fetchImpl = fetch, host = os.hostname(), checkpoint) {
  const headers = { Authorization: `Bearer ${cloud.apiKey}`, "Content-Type": "application/json; charset=utf-8" };
  let claims = [];
  try {
    const res = await fetchImpl(`${cloud.api}/coordination/active`, { headers, signal: AbortSignal.timeout(5000) });
    if (res.ok) ({ claims = [] } = await res.json());
  } catch { return 0; }
  const adopted = [];
  for (const cl of claims) {
    if (cl.machine || !checkoutTag(cl.reason).endsWith(`@${host}`)) continue; // another machine's, or one synced as presence
    const expires = Date.parse(cl.expires_at);
    if (!c.adopt({ resource: cl.resource, session: cl.session_id, intent: cl.reason, expires, status: cl.status, repo_id: cl.repo_id, parent_session: cl.parent_session })) continue;
    adopted.push(cl);
  }
  // One durable snapshot for the entire transfer. On failure leave the
  // cloud copies intact. Never release a replacement by resource name.
  if (!adopted.length || !checkpoint?.()) return adopted.length;
  for (const cl of adopted) {
    if (!cl.lease_id) continue;
    await fetchImpl(`${cloud.api}/coordination/release`, {
      method: "POST", headers: { ...headers, "X-Session-Id": cl.session_id },
      body: JSON.stringify({ lease_id: cl.lease_id, repo_id: cl.repo_id, session_id: cl.session_id, status: "completed" }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }
  return adopted.length;
}

/** The cloud key memro connect saved, like the hook's loadConfig. */
export function cloudConfig(env = process.env) {
  const creds = readCredentials(path.join(memroHome(), ".memro", "credentials.json"), env.MEMRO_API_KEY ? false : undefined) || {};
  return accountConfig(creds, env);
}

// Resolve only the explicitly installed binary in this private profile. Never
// run a path supplied by a checkout, the working directory or local.json.
export const fastBinary = () => path.join(memroHome(), ".memro", "bin", process.platform === "win32" ? "memro-blood.exe" : "memro-blood");
export function startFast(port) {
  if (!verifiedBinary(fastBinary())) throw Error("Missing verified Blood binary.");
  const child = spawn(fastBinary(), ["--offline"], {
    cwd: path.dirname(localFile()), detached: true, stdio: "ignore",
    env: { HOME: memroHome(), USERPROFILE: memroHome(), MEMRO_HOME: memroHome(),
      MEMRO_LOCAL_PORT: String(port), SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
  });
  child.on("error", () => {});
  child.unref();
  return child;
}

// realpath: see hook.js; without it a symlinked path exited at once and never listened.
if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] || ".")).href) {
  // A second copy finds the port taken and exits: one coordinator per machine.
  const settings = readLocal();
  const cloud = cloudConfig();
  if (!cloud && !sqliteAvailable()) {
    console.error(sqliteMessage);
    process.exit(1);
  }
  const startNode = (fallback = false) => {
    const ephemeral = process.env.MEMRO_LOCAL_PORT === "0";
    const port = ephemeral ? 0 : Number(process.env.MEMRO_LOCAL_PORT) || settings.port || DEFAULT_PORT;
    return serve({ cloud, fallback, port,
      restart: import.meta.url.endsWith("/memro-local.mjs") ? restartCoordinator : null, onHomeGone: () => process.exit(0) }).then((s) => {
      for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { s.close(); process.exit(0); });
    }, err => process.exit(cloud && err.code === "EADDRINUSE" ? portOccupiedExit : 0));
  };
  if (settings.engine !== "blood") startNode();
  else if (settings.enabled) {
    // A hook can restart the chosen coordinator after a crash. If the binary
    // has disappeared or fails at startup, Node must win the same lock first.
    let child;
    try { child = startFast(0); }
    catch { startNode(true); }
    if (child) {
      child.ref();
      const fallback = () => {
        clearInterval(ready);
        if (child.exitCode !== 3) startNode(true);
      };
      const ready = setInterval(() => {
        if (child.pid && readLocal().pid === child.pid) {
          clearInterval(ready);
          child.unref();
        }
      }, 25);
      child.once("error", fallback);
      child.once("exit", fallback);
    }
  }
}
