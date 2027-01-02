// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// `memro doctor`: for each tool, which Memro config it uses (project or
// global), where its key comes from, and whether the server accepts that key
// and lists its tools. It reads config files and talks to the Memro MCP server
// itself; it can't see what a running tool actually loaded.

import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import os from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { SERVER_NAME, KEY_ENV, HOOK_TARGETS, HOOK_FILE, checkHooks, hookSettingsFile, readJSON } from "./clients.js";
import { START, hasOwnMemroGuidance } from "./instructions.js";

const SERVER_KEYS = ["mcpServers", "servers", "mcp", "context_servers"];

function offlineServer(command, args) {
  const entry = Array.isArray(args) && args.find(arg => typeof arg === "string" && path.basename(arg) === "memro-mcp.mjs");
  if (entry) return { offline: true, entry, stdio: { command, args }, auth: {},
    ...(args.includes("--tools=lite") && { profile: "lite" }) };
}

/** The Memro entry in one tool's config file: { url, auth } or null. auth is
 * { key }, { env } (a variable to read the key from) or {} when there is none. */
export function readServer(file) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, "utf8");
  if (file.endsWith(".toml")) return readCodex(text);
  let cfg;
  try { cfg = JSON.parse(text); } catch { return null; }
  const entry = SERVER_KEYS.map((k) => cfg?.[k]?.[SERVER_NAME]).find(Boolean);
  if (!entry) return null;
  const args = Array.isArray(entry.command) ? entry.command.slice(1) : entry.args;
  const offline = offlineServer(Array.isArray(entry.command) ? entry.command[0] : entry.command, args);
  if (offline) return offline;
  const url = entry.url || entry.serverUrl || entry.httpUrl || (Array.isArray(args) ? args.find((a) => /^https?:\/\//.test(a)) : undefined);
  return { url, auth: parseAuth(entry.headers?.Authorization || entry.env?.MEMRO_AUTH) };
}

function readCodex(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === `[mcp_servers.${SERVER_NAME}]`);
  if (start < 0) return null;
  const body = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim().startsWith("[")) break;
    body.push(l);
  }
  const value = (re) => body.join("\n").match(re)?.[1];
  // Memro writes a JSON-compatible array of TOML basic strings. Codex
  // can reformat the same arguments across multiple lines.
  const args = value(/^[ \t]*args[ \t]*=[ \t]*(\[(?:[^"\\\]]|"(?:\\.|[^"\\])*")*\])/m);
  if (args) {
    try {
      const command = value(/^[ \t]*command[ \t]*=[ \t]*("(?:\\.|[^"\\])*")[ \t]*(?:#.*)?\r?$/m);
      const offline = offlineServer(command && JSON.parse(command), JSON.parse(args.replace(/,\s*\]$/, "]")));
      if (offline) return offline;
    } catch { /* keep checking for an HTTP configuration */ }
  }
  const env = value(/^\s*bearer_token_env_var\s*=\s*"([^"]+)"/m);
  return {
    url: value(/^\s*url\s*=\s*"([^"]+)"/m),
    auth: env ? { env } : parseAuth(value(/Authorization\s*=\s*"([^"]+)"/)),
  };
}

// A project's config file comes with the repository, so doctor sends a key only
// to Memro or to a server the person's own (user-scope) config already uses.
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ""; } };
const memroHost = (host) => host === "memro.co" || host.endsWith(".memro.co") || ["localhost", "127.0.0.1", "[::1]"].includes(host);

const CODEX_UNTRUSTED = "Codex ignores ./.codex/config.toml until you open Codex in this folder and trust it";

/** Whether Codex's own config marks `dir` as trusted: a [projects."<dir>"]
 * table with trust_level = "trusted" (the path as given or resolved). */
export function codexTrusts(globalConfig, dir) {
  if (!fs.existsSync(globalConfig)) return false;
  const lines = fs.readFileSync(globalConfig, "utf8").split("\n");
  const dirs = new Set([dir]);
  try { dirs.add(fs.realpathSync(dir)); } catch { /* keep the path as given */ }
  return [...dirs].some((d) => {
    const start = lines.findIndex((l) => l.trim() === `[projects.${JSON.stringify(d)}]`);
    if (start < 0) return false;
    for (const l of lines.slice(start + 1)) {
      if (l.trim().startsWith("[")) return false;
      if (/^\s*trust_level\s*=\s*"trusted"\s*$/.test(l)) return true;
    }
    return false;
  });
}

/** Find Memro's per-user reviews. Codex itself still checks whether each hash
 * matches the current definition before running a hook. */
function codexHooksNeedReview(configFile, scope, cwd) {
  const file = hookSettingsFile(scope, cwd, "codex");
  const config = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : "";
  const normalize = (p) => process.platform === "win32" ? path.normalize(p).toLowerCase() : path.normalize(p);
  const sources = new Set([normalize(path.resolve(file))]);
  try { sources.add(normalize(fs.realpathSync(file))); } catch { /* keep the configured path */ }
  const saved = new Set();
  for (const m of config.matchAll(/^\s*\[hooks\.state\.(.+)\][ \t]*\r?\n([^\[]*)/gm)) {
    if (!/^\s*trusted_hash\s*=\s*["']sha256:[a-f\d]{64}["']/im.test(m[2])) continue;
    const key = m[1];
    let id;
    try { id = key.startsWith("'") ? key.slice(1, -1) : JSON.parse(key); } catch { continue; }
    const parts = /^(.*):([a-z_]+:\d+:\d+)$/.exec(id);
    if (parts && sources.has(normalize(parts[1]))) saved.add(parts[2]);
  }

  const hooks = readJSON(file).hooks ?? {};
  return HOOK_TARGETS.codex.reporting.some((event) => {
    const label = event.replace(/[A-Z]/g, (c, i) => (i ? "_" : "") + c.toLowerCase());
    return hooks[event]?.some((group, i) => group.hooks?.some((hook, j) =>
      hook.command?.includes(".memro/hooks/") && !saved.has(`${label}:${i}:${j}`)));
  });
}

const keySource = (auth) => (auth.env ? `$${auth.env}` : auth.key ? "inline in config · use --env-key" : "none");

function readJSONQuiet(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function parseAuth(header) {
  if (typeof header !== "string" || !header) return {};
  const env = header.match(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/)?.[1];
  if (env) return { env };
  const key = header.replace(/^Bearer\s+/i, "").trim();
  return key ? { key } : {};
}

// An SSE server can keep the connection open after sending the tools/list
// response. Finish at that event, ignore notifications and bound both formats.
async function toolList(res) {
  const decoder = new TextDecoder();
  let buffer = "", bytes = 0, stream;
  const parseEvent = event => {
    const data = event.split(/\r?\n/).filter(s => s.startsWith("data:")).map(s => s.slice(5)).join("\n");
    if (data.trim()) return JSON.parse(data);
  };
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw Error("oversized tools list");
    buffer += decoder.decode(chunk, { stream: true });
    // Some proxies strip the event-stream content type. The previous
    // decoder accepted both formats based on the body alone.
    if (stream === undefined && buffer.trimStart()) stream = !buffer.trimStart().startsWith("{");
    if (!stream) continue;
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop();
    for (const event of events) {
      const message = parseEvent(event);
      if (message?.id === 1) return message.result?.tools;
    }
  }
  buffer += decoder.decode();
  const message = stream ? parseEvent(buffer) : JSON.parse(buffer);
  if (message?.id === 1) return message.result?.tools;
}

/** Ask the MCP server for its tools: { ok, status, tools, projectMemory } or { ok: false, error }.
 * `projectMemory` says whether `remember` takes the project the hook adds (ADR 0044): an older
 * server drops it and saves every memory for all projects. */
export async function checkServer(url, key) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      const error = [401, 403].includes(res.status) ? "key rejected" : "server returned " + res.status;
      return { ok: false, status: res.status, error };
    }
    const tools = await toolList(res);
    if (!Array.isArray(tools)) return { ok: false, error: "unexpected reply from the server" };
    const remember = tools.find((t) => t.name === "remember");
    return { ok: true, tools: tools.length, projectMemory: !remember || Boolean(remember.inputSchema?.properties?.project_id) };
  } catch (err) {
    if (!res) return { ok: false, error: "can't reach " + (hostOf(url) || "MCP server") + " (" + (err.cause?.code || err.name) + ")" };
    if (err.name === "AbortError" || err.name === "TimeoutError") return { ok: false, error: "MCP tools list timed out. Check the server and retry." };
    return { ok: false, error: "unexpected reply from the server" };
  }
}

function reportingHealth(client, scopes, cwd, mcpScope) {
  const { id } = client;
  if (!HOOK_TARGETS[id]) {
    return mcpScope ? { hookNote: "memory is configured; this client has no Memro agent reporting adapter" } : {};
  }
  const config = id === "codex" ? client.file("user", cwd) : null;
  const hookScopes = scopes.filter((scope) => scope !== "project" || !config || codexTrusts(config, cwd));
  const hooks = hookScopes.map((scope) => ({ ...checkHooks({ scope, cwd, tool: id }), scope }));
  const good = hooks.find((h) => h.configured);
  const broken = hooks.find((h) => h.problem);
  if (!good) {
    const scopeFlag = mcpScope === "project" ? " --project" : "";
    return { hookProblem: `${broken?.problem ?? "missing agent reporting hooks"} · ${cliCommand()} connect${scopeFlag} --client ${id}` };
  }
  if (config && codexHooksNeedReview(config, good.scope, cwd)) {
    return { hooksRegistered: true, hookProblem: "Codex has no saved approval for some Memro hooks · review them with /hooks" };
  }
  return { hooksRegistered: true, hookNote: [
    "agent reporting hooks are registered",
    good.note,
    config && "review new or changed Memro hooks in Codex with /hooks",
  ].filter(Boolean).join(" · ") };
}

/**
 * One row per tool: the config it uses (project overrides global), where the
 * key comes from, and the server's answer. Tools with no Memro config are
 * reported only when installed. `check` is checkServer, injectable for tests.
 */
export async function diagnose(clients, { cwd, inProject, env = process.env, check = checkServer }) {
  const cache = new Map();
  const probes = [];
  const probe = (url, key) => {
    const id = `${url}\n${key}`;
    if (!cache.has(id)) cache.set(id, check(url, key));
    return cache.get(id);
  };
  const ownHosts = new Set(clients.map((c) => hostOf(readServer(c.file("user", cwd))?.url)).filter(Boolean));
  const rows = [];
  for (const c of clients) {
    const scopes = (inProject && c.supportsScope("project") ? ["project", "user"] : ["user"]);
    const found = scopes.map((scope) => ({ scope, file: c.file(scope, cwd) }))
      .map((s) => ({ ...s, server: readServer(s.file) }))
      .filter((s) => s.server);
    // Claude Code's private per-project servers (`--scope local`) sit in
    // ~/.claude.json under the project's path and beat .mcp.json.
    // Codex ignores a project's .codex/config.toml until the folder is trusted.
    let ignoredProject = null;
    if (c.id === "codex" && found[0]?.scope === "project" && !codexTrusts(c.file("user", cwd), cwd)) {
      const ignored = found.shift();
      ignoredProject = ignored.file;
      if (!found.length) {
        rows.push({ client: c, scope: "project", file: ignored.file, overridden: [], keySource: keySource(ignored.server.auth), problem: CODEX_UNTRUSTED });
        continue;
      }
    }
    const claudeState = c.id === "claude-code" ? readJSONQuiet(c.file("user", cwd))?.projects?.[cwd] : null;
    const local = claudeState?.mcpServers?.[SERVER_NAME];
    if (inProject && local) {
      found.unshift({ scope: "local", file: `${c.file("user", cwd)} (this project)`, server: { url: local.url, auth: parseAuth(local.headers?.Authorization) } });
    }
    if (!found.length) {
      if (c.detect({ scope: inProject ? "project" : "user", cwd })) {
        rows.push({ client: c, problem: "not connected", ...reportingHealth(c, scopes, cwd) });
      }
      continue;
    }
    const [active, ...overridden] = found;
    const row = { client: c, scope: active.scope, file: active.file, overridden: overridden.map((s) => s.file) };
    const { url, auth } = active.server;
    const fromRepo = active.scope === "project";
    const key = auth.key || (auth.env && env[auth.env]);
    row.keySource = keySource(auth);
    if (fromRepo && claudeState?.disabledMcpjsonServers?.includes(SERVER_NAME)) {
      row.problem = "turned off for this project in Claude Code (/mcp to turn it on)";
    } else if (active.server.offline) {
      row.offline = true;
      // Inspect the known installation only. Never execute a command or
      // access an arbitrary network path supplied by a project config.
      const entry = path.join(path.dirname(HOOK_FILE()), "memro-mcp.mjs");
      if (path.relative(entry, active.server.entry) === "") {
        try {
          if (!fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) {
            row.problem = `Local memory launcher missing. Run ${cliCommand()} connect --offline` +
              (fromRepo ? " --project" : "") + " --client " + c.id;
          }
        } catch { row.problem = "Cannot inspect the local memory launcher. Check file permissions."; }
      }
      if (!row.problem) row.tools = active.server.profile === "lite" ? 2 : 5;
    } else if (!url) row.problem = "no server URL";
    else if (fromRepo && auth.env && auth.env !== KEY_ENV) row.problem = `this project's config reads $${auth.env}, not $${KEY_ENV}: not checked`;
    else if (fromRepo && !memroHost(hostOf(url)) && !ownHosts.has(hostOf(url))) row.problem = `this project's config points to ${hostOf(url) || url}, not your Memro server: not checked`;
    else if (auth.env && !env[auth.env]) row.problem = `$${auth.env} is not set`;
    else if (!key) row.problem = "no key";
    else {
      probes.push(Promise.resolve(probe(url, key)).then(res => {
        if (res.ok) row.tools = res.tools;
        else row.problem = res.error;
        if (res.ok && res.projectMemory === false) row.problem = "the server keeps no project memory (an older Memro server): every memory is shared by all your projects";
      }));
    }
    Object.assign(row, reportingHealth(c, scopes, cwd, active.scope));
    if (ignoredProject && !row.problem) row.problem = `uses the global config: ${CODEX_UNTRUSTED}`;
    // Tools read their global instructions and the project's together.
    const ruleFiles = [...new Set((inProject ? ["project", "user"] : ["user"]).map((s) => c.rules(s, cwd)).filter(Boolean))];
    if (ruleFiles.length) {
      row.instructions = ruleFiles.some((f) => {
        const text = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
        return text.includes(START) || hasOwnMemroGuidance(text);
      });
    }
    rows.push(row);
  }
  await Promise.all(probes);
  return rows;
}

// Exercise the configured write path, then read the account board directly.
// A local 200 alone doesn't establish that another machine can see status.
export async function probeBoard({ api, key, local = {}, fetchImpl = fetch,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  if (!key) return { skipped: true, message: `No account key to check. Run ${cliCommand()} connect.` };
  const session = "doctor:" + randomUUID();
  const resource = "agents/" + session;
  const machine = os.hostname();
  const throughLocal = local.enabled !== false && Number.isInteger(local.port) && local.port > 0 && local.port <= 65535 && !!local.token;
  const writeApi = throughLocal ? "http://127.0.0.1:" + local.port : api;
  const route = throughLocal ? "via local coordinator" : "direct to account";
  const send = async (path, body) => {
    const response = await fetchImpl((body ? writeApi : api) + "/coordination/" + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(2500),
      headers: { Authorization: "Bearer " + (body && throughLocal ? local.token : key),
        "X-Session-Id": session, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw Error("probe failed");
    return path === "release" ? null : response.json();
  };
  const lease = { resource, session_id: session };
  let phase = "post", release = true, confirmed = false, cleanupFailed = false;
  try {
    const response = await send("claim", { ...lease, hook_probe: true, ttl_seconds: 30, intent: "idle",
      status: { v: 1, tool: "doctor", state: "idle", machine, state_since: new Date().toISOString() } });
    release = response.granted === true;
    if (release) {
      phase = "read back";
      for (const delay of throughLocal ? [0, 750, 1750, 2000] : [0]) {
        if (delay) await pause(delay);
        const result = await send("active?resource=" + encodeURIComponent(resource));
        confirmed = result.claims?.some((c) => c.resource === resource && c.session_id === session &&
          c.status?.machine === machine && c.status?.tool === "doctor" && c.status?.state === "idle" && !c.released_at);
        if (confirmed) break;
      }
    }
  } catch { /* Don't print URLs, credentials or server-provided error text. */ }
  finally {
    if (release) {
      try { await send("release", { ...lease, status: "completed" }); }
      catch { cleanupFailed = true; }
    }
  }
  const message = confirmed ? "Status from " + machine + " reached the account board " + route + "."
    : "Could not " + phase + " this machine's status probe " + route + ". Check connectivity and account settings.";
  let syncNote = "";
  if (!confirmed && throughLocal) {
    try {
      const status = await fetchImpl("http://127.0.0.1:" + local.port + "/coordination/status", {
        headers: { Authorization: "Bearer " + local.token },
        signal: AbortSignal.timeout(500),
      });
      if (status.ok) {
        const localStatus = await status.json();
        const sync = localStatus.last_sync;
        if (sync?.status != null) {
          syncNote = ` Last local sync: HTTP ${sync.status}${sync.reason ? " · " + sync.reason : ""}.`;
        }
      }
    } catch { /* Board diagnostics still stand without the local sync detail. */ }
  }
  return { ok: !!confirmed && !cleanupFailed, message: message + syncNote + (cleanupFailed ? " Cleanup unconfirmed. The short lease will expire." : "") };
}

/** This machine's hook health over the last `hours`, from ~/.memro/hooks/log.jsonl
 * lines (#283): per event, how many ran and their p50/p95 milliseconds, plus
 * how many went over budget or failed. */
export function hookHealth(lines, { now = Date.now(), hours = 24 } = {}) {
  const since = now - hours * 3_600_000;
  const events = new Map();
  let overBudget = 0, failed = 0;
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const at = Date.parse(e?.t || e?.at || "");
    if (!(at >= since && at <= now)) continue;
    if (e.outcome === "hook-done" && Number.isFinite(e.ms) && e.ms >= 0 && typeof e.event === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(e.event)) {
      const list = events.get(e.event) || [];
      list.push(e.ms);
      events.set(e.event, list);
    } else if (/over-budget$/.test(e.outcome || "")) overBudget++;
    else if (/-failed$/.test(e.outcome || "")) failed++;
  }
  const pct = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  const rows = [...events].map(([event, ms]) => {
    ms.sort((a, b) => a - b);
    return { event, count: ms.length, p50: pct(ms, 0.5), p95: pct(ms, 0.95) };
  }).sort((a, b) => b.count - a.count);
  return { rows, overBudget, failed };
}

// Older servers omit key_scope. A tenant ID alone cannot tell us the board.
export function keyScope(who) {
  if (who?.key_scope === "team") {
    const name = String(who.team_name || who.team_id || "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
    return { label: name ? "Team · " + name : "Team" };
  }
  if (who?.key_scope !== "personal") return { label: "Unknown" };
  const hint = who.team_available === true
    ? `Run ${cliCommand()} connect and pick your team to join its board.`
    : "";
  return { label: "Personal", hint };
}

// Offline hooks keep the same bounded local log with either coordinator.
// Limit output to coordination fields and never echo raw command payloads.
export function localTimeline(lines, session) {
  const entries = [];
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.session !== session || !e.outcome || !Number.isFinite(Date.parse(e.t))) continue;
    const clean = s => String(s || "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 500);
    entries.push({ at: e.t, kind: clean(e.event || e.tool || "hook"), outcome: clean(e.outcome),
      resource: clean(e.resource), detail: Number.isFinite(e.ms) ? e.ms + " ms" : "" });
  }
  return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 100);
}
