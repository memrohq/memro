// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { filteredRecall } from "./memory-context.js";
import { fitSearchBudget } from "./recall-budget.js";
export { fitRecallBudget } from "./recall-budget.js";
import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHmac, createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "./child.js";
import { readCredentials } from "./keychain.js";
import { markStale } from "./memory-staleness.js";
import { memroHome } from "./home.js";
import { searchableContent, embeddingQuery } from "./local-search.js";

const installed = import.meta.url.endsWith("/memro-mcp.mjs");
const settings = name => JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", name), "utf8"));
const memoryMaxChars = 10_000;
const string = { type: "string", minLength: 1 };
const project_id = { ...string, maxLength: 200, description: "Set by hooks. Omit." };
const save_id = { ...string, maxLength: 36, description: "Lowercase UUID. Reuse for retries of the same local save." };
const holder_session = { ...string, description: "Set by hooks. Omit." };
const tool = (name, description, properties, required = []) => ({
  name, description, inputSchema: { type: "object", properties, required, additionalProperties: false },
});
const tools = [
  tool("remember", "Save a fact on this machine for later sessions.", {
    content: { ...string, maxLength: memoryMaxChars }, save_id, type: { ...string, maxLength: 40 }, project_id, holder_session,
  }, ["content"]),
  tool("recall", "Find local memories by keyword and, when configured, by meaning.", {
    query: string, limit: { type: "integer", minimum: 1, maximum: 50 }, project_id,
    token_budget: { type: "integer", minimum: 16, maximum: 1000000,
      description: "Fit whole results in about N tokens (4 UTF-8 bytes each). Increase if budget_exceeded." },
  }, ["query"]),
  tool("get_active_work", "List local agents, claims and intents.", {}),
  tool("claim_task", "Claim a file or task on this machine.", {
    resource: string, intent: string, holder_session, ttl: { type: "integer", minimum: 1, maximum: 7200 },
  }, ["resource", "intent"]),
  tool("release_task", "Release a claim. To confirm a handoff, include lease_id and handoff_id from claim_task.", { resource: string, holder_session, lease_id: string, handoff_id: string }, ["resource"]),
];

// Keep injected fields in the schema so clients can validate hook edits.
// Lite omits manual coordination tools. Hooks still coordinate file writes.
const injected = { type: "string" };
const liteTools = [
  tool("remember", "Save a fact.", {
    content: { ...string, maxLength: memoryMaxChars }, save_id, project_id: injected, holder_session: injected,
  }, ["content"]),
  tool("recall", "Find saved facts.", {
    query: string, project_id: injected, limit: { type: "integer", minimum: 1, maximum: 50 },
  }, ["query"]),
];

// Authenticate the listener before sending it a token or memory. A stale
// local.json can name a port since taken by an unrelated program.
async function target() {
  try {
    const { port, token } = settings("local.json");
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) return;
    const url = "http://127.0.0.1:" + port;
    const nonce = randomUUID();
    const res = await fetch(url + "/health?nonce=" + nonce, { redirect: "error", signal: AbortSignal.timeout(1500) });
    const health = res.ok && await res.json();
    if (health?.proof === createHmac("sha256", token).update(nonce).digest("hex")) {
      return { url, token, saveIds: health.save_ids === true, memoryMaxChars: health.memory_max_chars, distinct: health.distinct_search, blood: health.engine === "blood", vectors: health.query_vectors === true };
    }
  } catch { /* starting up or not yet listening */ }
}

// Docker and older coordinators expose only the first 50 raw candidates.
// A full page there cannot tell us whether another distinct fact exists.
function boundedSearch(route) {
  if (!route.startsWith("/search?")) return route;
  const params = new URLSearchParams(route.slice(8));
  if (!params.has("distinct")) return route;
  params.delete("distinct");
  params.set("limit", "50");
  return "/search?" + params;
}

let queryWorker;
async function queryVector(query) {
  try {
    const config = settings("light-search.json");
    if (config.provider !== "local") return null;
    const { localModel, localProfile } = await import("./light-model.js");
    const profile = localModel(config.model);
    if (profile.model !== localProfile.model || profile.version !== localProfile.version || profile.dims !== localProfile.dims) return null;
    const { queryHelper } = await import("./blood-query.js");
    queryWorker ??= queryHelper(path.join(memroHome(), ".memro"));
    return await queryWorker.embed(embeddingQuery(query));
  } catch { return null; }
}

async function request(route, body, budget) {
  if (process.env.MEMRO_API_KEY) throw Error("Local MCP does not use environment API keys.");
  const file = path.join(memroHome(), ".memro", "credentials.json");
  const creds = readCredentials(file, false);
  if (creds?.local_stack) {
    if (route === "/context") return { results: [] };
    if (body?.save_id) throw Error("save_id requires the offline coordinator.");
    route = boundedSearch(route);
    const stack = settings("stack/settings.json");
    const active = creds.api_key ? creds : readCredentials(file);
    if (!Number.isInteger(stack.port) || stack.port < 1 || stack.port > 65535 ||
        stack.project !== creds.local_stack || creds.api_url !== "http://127.0.0.1:" + stack.port ||
        active?.local_stack !== stack.project || active?.api_url !== creds.api_url || !active?.api_key) {
      throw Error("Local server credentials unavailable. Run memro local status.");
    }
    const headers = { Authorization: "Bearer " + active.api_key, "Content-Type": "application/json" };
    if (route === "/memory") {
      const { saved_by, ...memory } = body;
      body = { ...memory, metadata: { agent_session: saved_by } };
    }
    const res = await fetch(creds.api_url + route, {
      method: body ? "POST" : "GET", headers, redirect: "error",
      signal: AbortSignal.timeout(30000), body: body && JSON.stringify(body),
    });
    if (!res.ok) throw Error("Local server returned " + res.status);
    return responseData(route, res);
  }
  if (creds?.mode !== "local") throw Error("Start memro local up or run memro connect --offline first.");
  let local = await target();
  if (!local) {
    const script = fileURLToPath(new URL(installed ? "./memro-local.mjs" : "./local.js", import.meta.url));
    const child = spawn(process.execPath, [script], { cwd: path.parse(script).root, detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    const deadline = Date.now() + 10000;
    while (!local && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
      local = await target();
    }
  }
  if (!local) throw Error("Local coordinator unavailable. Run memro doctor.");
  if (body?.save_id && !local.saveIds) throw Error("Update and restart the offline coordinator to use save_id.");
  if (!local.distinct) route = boundedSearch(route);
  if (route === "/memory") body = {...body, saved_via:"mcp"};
  const semantic = local.blood && route.startsWith("/search?") && process.env.MEMRO_BLOOD_SEMANTIC === "1";
  if (semantic && local.vectors) {
    const params = Object.fromEntries(new URLSearchParams(route.slice(8)));
    const vector = await queryVector(params.query);
    if (vector) {
      route = "/search";
      body = { ...params, ...vector };
    }
  }
  // Pack once after filtering and including the search mode in the byte count.
  if (budget && !semantic) route += "&token_budget=" + budget;
  if (route === "/memory" && body.content.length > memoryMaxChars && local.memoryMaxChars !== memoryMaxChars) {
    throw Error("Restart the updated local coordinator before saving this long Unicode memory.");
  }
  const res = await fetch(local.url + route, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30000),
    headers: { Authorization: "Bearer " + local.token, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (res.status === 503 && (route === "/memory" || route.startsWith("/search?"))) {
    const detail = await res.json().catch(() => null);
    if (detail?.code === "sqlite_required") {
      throw Error("Your offline notes need Node 22.13 or newer with node:sqlite enabled. After updating, run memro local off and memro local on when agents are idle.");
    }
  }
  if (!res.ok) throw Error("Local coordinator returned " + res.status);
  if (semantic) {
    const data = await res.json();
    if (data.search_mode !== "hybrid") {
      data.search_mode = "keyword";
      data.notice ??= "Local query model or compatible vectors unavailable. Using keyword search.";
    }
    return data;
  }
  return responseData(route, res);
}

async function responseData(route, res) {
  if (route !== "/memory") return res.json();
  const data = await res.json().catch(() => null);
  if (typeof data?.id !== "string" || !data.id.trim()) {
    throw Error("Could not confirm the save. Check recall before retrying.");
  }
  return data;
}

function validate(name, args, available) {
  const schema = available.find(tool => tool.name === name)?.inputSchema;
  if (!schema || !args || typeof args !== "object" || Array.isArray(args)) throw Error("Invalid tool or arguments");
  for (const field of schema.required) if (!Object.hasOwn(args, field)) throw Error("Missing " + field);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw Error("Invalid " + key);
    const rule = key === "project_id" ? project_id : schema.properties[key];
    if (rule.type === "integer") {
      if (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum) throw Error("Invalid " + key);
      continue;
    }
    if (typeof value !== "string" || !value.trim()) throw Error("Invalid " + key);
    const limit = rule.maxLength ?? 10000;
    if (value.length > limit && (key !== "content" || value.length > 2 * limit || [...value].length > limit)) {
      throw Error("Invalid " + key);
    }
  }
}

// UUIDv5, URL namespace. Match the server and Python MCP for the same window.
function conversationID(label) {
  const bytes = createHash("sha1").update(Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex"))
    .update("memro/session/" + label).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

async function call(name, args, session, available) {
  validate(name, args, available);
  if (name === "get_active_work") return request("/coordination/active");
  if (name === "claim_task" || name === "release_task") {
    if (args.handoff_id && !args.lease_id) throw Error("A handoff receipt requires lease_id");
    return request(name === "claim_task" ? "/coordination/claim" : "/coordination/release", {
      resource: args.resource, session_id: args.holder_session || session, intent: args.intent, ttl_seconds: args.ttl, lease_id: args.lease_id,
      ...(args.handoff_id && { handoff_ack: args.handoff_id, status: "completed" }),
    });
  }
  const { projectOf } = await import(installed ? "./memro-hook.mjs" : "./hook.js");
  if (name === "recall" && process.env.MEMRO_CONTEXT !== undefined) {
    if (process.env.MEMRO_CONTEXT !== "1") return { results: [] };
    return filteredRecall(args, available === liteTools, () => settings("context-policy.json"),
      project => request("/context", { query: args.query, project_id: project }));
  }
  const project_id = args.project_id || projectOf();
  if (name === "remember") {
    const label = args.holder_session && !args.holder_session.startsWith("mcp:") ? args.holder_session : session;
    return request("/memory", { content: args.content, save_id: args.save_id, memory_type: args.type, project_id, saved_by: label, session_id: conversationID(label) });
  }
  // An empty project means all projects at the coordinator. When launched
  // outside a project, ask for global results only.
  // Match hosted recall's bounded shortlist and respect an explicit limit.
  const lite = available === liteTools;
  const limit = args.limit ?? (lite ? 3 : Math.min(50, Math.max(10, Math.floor((args.token_budget || 0) / 30))));
  const found = await request("/search?" + new URLSearchParams({
    query: args.query, limit: String(limit), project_id: project_id || session, ...(lite && { distinct: "true" }),
  }), undefined, lite ? undefined : args.token_budget);
  if (!project_id) found.results = found.results.filter(item => !item.project_id);
  const checkout = () => projectOf(process.cwd(), "", {readOnly:true});
  const mark = value => markStale(value, project_id, args.token_budget, checkout);
  if (lite) {
    const page = liteResults(found, limit);
    const sources = new Map(mark(found).results.filter(m => m.staleness).map(m => [m.id, m]));
    for (const row of page.results) {
      const source = sources.get(row.id);
      if (!source) continue;
      const {staleness, saved_by, saved_via, project_id} = source;
      Object.assign(row, {staleness, saved_by, saved_via, project_id});
    }
    return { ...page, ...(found.search_mode && { search_mode: found.search_mode }),
      ...(found.fallback && { fallback: found.fallback }),
      ...(found.notice && { notice: found.notice }) };
  }
  if (!args.token_budget) return mark(found);
  // Older coordinators and the local stack return an unpacked shortlist.
  // Re-check after project filtering, retaining any upstream omission warning.
  return mark(fitSearchBudget(found.results, args.token_budget, found, found.budget_exceeded === true));
}

export function liteResults(found, limit) {
  const results = [], seen = new Set();
  for (const row of found.results) {
    const content = searchableContent(row.content);
    const key = JSON.stringify([row.project_id ?? row.scope, content]);
    if (seen.has(key)) continue;
    if (results.length === limit) return { results, more: true };
    seen.add(key);
    const global = row.scope === "global" || row.project_id === "";
    results.push({ id: row.id ?? row.memory_id, content, created_at: row.created_at,
      ...(row.contradiction && { contradiction: row.contradiction }), ...(global && { scope: "global" }) });
  }
  if (found.more) return { results, more: true };
  if (found.more == null && found.results.length === 50) return { results, truncated: true };
  return { results };
}

export async function serveMCP(profile) {
  const available = profile === "lite" ? liteTools : tools;
  const session = "mcp-window:" + randomUUID();
  const reply = (id, fields) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...fields }) + "\n");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    let msg;
    try { msg = JSON.parse(line); } catch { reply(null, { error: { code: -32700, message: "Parse error" } }); continue; }
    if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      reply(null, { error: { code: -32600, message: "Invalid request" } });
      continue;
    }
    if (!Object.hasOwn(msg, "id")) continue;
    const { id, method, params } = msg;
    if (method === "initialize") {
      const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
      reply(id, { result: { protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: "memro-local", version: "1.0.0" } } });
    } else if (method === "ping") reply(id, { result: {} });
    else if (method === "tools/list") reply(id, { result: { tools: available } });
    else if (method === "tools/call") {
      try {
        const value = await call(params?.name, params?.arguments ?? {}, session, available);
        reply(id, { result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
      } catch (error) {
        reply(id, { result: { isError: true, content: [{ type: "text", text: error.message }] } });
      }
    } else reply(id, { error: { code: -32601, message: "Method not found" } });
  }
}

// Replace this process before consuming stdin. A failed probe leaves the entire
// stream for Node. Never replay a tool call after dispatch to another engine.
async function nativeSession() {
  if (process.env.MEMRO_BLOOD_MCP !== "1" || process.env.MEMRO_API_KEY ||
      process.env.MEMRO_BLOOD_SEMANTIC === "1" || process.platform === "win32" ||
      typeof process.execve !== "function") return;
  try {
    const cfg = settings("local.json");
    const creds = settings("credentials.json");
    if (!cfg.enabled || cfg.engine !== "blood" || cfg.port === 47817 || cfg.port < 1024 ||
        typeof cfg.token !== "string" || cfg.token.length < 32 || creds.mode !== "local" ||
        "local_stack" in creds || "api_key" in creds) return;
    const home = memroHome();
    const bin = path.join(home, ".memro", "bin", "memro-blood");
    const { verifiedBinary } = await import("./blood-download.js");
    if (!verifiedBinary(bin) || !(await target())?.blood) return;
    const { projectOf } = await import("./memro-hook.mjs");
    const project = projectOf();
    if (!project) return;
    const env = { HOME: home, MEMRO_HOME: home, MEMRO_PROJECT: project };
    // The native history reader needs Git and must respect the same opt-out.
    // Forward only the presence of a context filter, never its contents.
    if (process.env.PATH) env.PATH = process.env.PATH;
    if (process.env.MEMRO_STALE === "0") env.MEMRO_STALE = "0";
    if (process.env.MEMRO_CONTEXT !== undefined) env.MEMRO_CONTEXT = "1";
    const { isDeepStrictEqual } = await import("node:util");
    const probe = execFileSync(bin, ["--mcp"], { env, timeout: 3000, encoding: "utf8",
      input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' });
    if (!isDeepStrictEqual(JSON.parse(probe).result.tools, tools)) return;
    process.execve(bin, [bin, "--mcp"], env);
  } catch { /* Keep the normal local server on unsupported installs. */ }
}

if (installed) {
  const lite = process.argv.includes("--tools=lite");
  // Older launchers can pass the tool probe without supporting the policy.
  // Keep filtered sessions here. Direct Blood --mcp enforces its own policy.
  if (!lite && process.env.MEMRO_CONTEXT === undefined) await nativeSession();
  await serveMCP(lite ? "lite" : undefined);
}
