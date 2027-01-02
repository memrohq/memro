// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "./child.js";
import { projectOf } from "./hook.js";
import { readCredentials } from "./keychain.js";

const MAX_REQUEST_BYTES = 20 << 20;
const MAX_JSON_RESPONSE_BYTES = 32 << 20;
const MAX_SSE_LINE_BYTES = 1 << 20;
const RESERVATION_TTL_SECONDS = 15 * 60; // outlives the 10-minute provider timeout

/** Conservative admission bound shared with memro-cloud's task model gateway. */
export function estimateModelCostNanos(provider, model, inputTokens, outputTokens) {
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens) || inputTokens < 0 || outputTokens < 0 ||
      inputTokens > 1_000_000_000 || outputTokens > 1_000_000_000) return null;
  let inputPerMillion;
  let outputPerMillion;
  if (provider === "claude" && model.startsWith("claude-")) {
    inputPerMillion = 15_000_000_000;
    outputPerMillion = 75_000_000_000;
  } else if (provider === "codex" && (model.startsWith("gpt-") || model.startsWith("o"))) {
    inputPerMillion = 12_000_000_000;
    outputPerMillion = 60_000_000_000;
  } else {
    return null;
  }
  const roundedCost = (tokens, rate) => Math.ceil(tokens * rate / 1_000_000);
  return roundedCost(inputTokens, inputPerMillion) + roundedCost(outputTokens, outputPerMillion);
}

// Anthropic list prices, USD per million tokens: [model, input, output, cache read].
// Cache writes cost 1.25x input (5-minute TTL) or 2x (1-hour TTL).
const CLAUDE_RATES = [
  [/^claude-(fable|mythos)-5-1/, 10, 50, 0.25],
  [/^claude-(fable|mythos)-5/, 10, 50, 1],
  [/^claude-opus-5-5/, 4, 20, 0.2],
  [/^claude-opus-(5|4-[5-8])(?!\d)/, 5, 25, 0.5],
  [/^claude-sonnet-5/, 2, 10, 0.2],
  [/^claude-(sonnet-4|3-7-sonnet)/, 3, 15, 0.3],
  [/^claude-haiku-5-5/, 0.1, 0.5, 0.01],
  [/^claude-haiku-4-5/, 1, 5, 0.1],
];
const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheWriteTokens", "cacheWrite1hTokens", "cacheReadTokens", "webSearchRequests"];

/** What a completed Claude request cost, from its reported usage. Unlisted models get the highest rates. */
export function priceClaudeUsage(model, usage) {
  if (!USAGE_FIELDS.every((field) => Number.isSafeInteger(usage?.[field]) && usage[field] >= 0 && usage[field] <= 1_000_000_000)) return null;
  const [, input, output, read] = CLAUDE_RATES.find(([pattern]) => pattern.test(model)) || [null, 15, 75, 1.5];
  const prompt = usage.inputTokens + usage.cacheWriteTokens + usage.cacheReadTokens;
  const scale = /^claude-haiku-5-5/.test(model) && prompt > 100_000 ? 5 : 1; // Haiku 5.5's long-prompt tier
  const write1h = Math.min(usage.cacheWrite1hTokens, usage.cacheWriteTokens);
  const nanosPerToken = scale * 1000; // $1 per million tokens = 1000 nanodollars per token
  return Math.ceil(nanosPerToken * (input * usage.inputTokens + output * usage.outputTokens + read * usage.cacheReadTokens +
    1.25 * input * (usage.cacheWriteTokens - write1h) + 2 * input * write1h) + usage.webSearchRequests * 10_000_000); // $10 per 1,000 searches
}

/** Read usage from a JSON or SSE response as it streams, without holding a stream in memory. */
export function usageMeter(sse) {
  const usage = Object.fromEntries(USAGE_FIELDS.map((field) => [field, 0]));
  const decoder = new TextDecoder();
  let complete = false;
  let pending = "";
  let skipping = false;
  const json = [];
  let jsonSize = 0;
  const take = (text) => {
    let root;
    try { root = JSON.parse(text); } catch { return; }
    if (root?.type === "message_stop" || (!sse && root?.type === "message")) complete = true;
    const found = root?.usage || root?.message?.usage;
    if (!found || typeof found !== "object") return;
    const counts = {
      inputTokens: found.input_tokens, outputTokens: found.output_tokens, cacheWriteTokens: found.cache_creation_input_tokens,
      cacheWrite1hTokens: found.cache_creation?.ephemeral_1h_input_tokens, cacheReadTokens: found.cache_read_input_tokens,
      webSearchRequests: found.server_tool_use?.web_search_requests,
    };
    // message_start and message_delta each carry counts so far; keep the largest.
    for (const [field, value] of Object.entries(counts)) {
      if (Number.isSafeInteger(value) && value >= 0) usage[field] = Math.max(usage[field], value);
    }
  };
  const line = (text) => {
    const data = text.trim();
    if (data.startsWith("data:") && /"usage"|message_stop/.test(data)) take(data.slice(5).trim());
  };
  return {
    push(chunk) {
      if (!sse) {
        jsonSize += chunk.length;
        if (jsonSize <= MAX_JSON_RESPONSE_BYTES) json.push(Buffer.from(chunk));
        return;
      }
      pending += decoder.decode(chunk, { stream: true });
      for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
        if (!skipping) line(pending.slice(0, nl));
        skipping = false;
        pending = pending.slice(nl + 1);
      }
      if (pending.length > MAX_SSE_LINE_BYTES) { pending = ""; skipping = true; } // a long text delta, never usage
    },
    /** Usage for a response that finished, else null: the caller then bills its estimate. */
    finish() {
      if (sse) line(pending + decoder.decode());
      else if (jsonSize <= MAX_JSON_RESPONSE_BYTES) take(Buffer.concat(json).toString("utf8"));
      return complete && usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens > 0 ? usage : null;
    },
  };
}

/** Read usage from a whole JSON or SSE body. Missing or incomplete usage returns null. */
export function parseModelUsage(provider, body) {
  if (provider !== "claude") return null;
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ""));
  const meter = usageMeter(/^\s*(event|data):/m.test(buffer.toString("utf8")));
  meter.push(buffer);
  return meter.finish();
}

function jsonResponse(res, status, body) {
  if (res.headersSent || res.destroyed) return res.destroy();
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readRequest(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Write to a client that may have gone away; never wait on a closed socket. */
async function send(res, chunk) {
  if (res.destroyed) return;
  if (!res.write(chunk)) await Promise.race([once(res, "drain"), once(res, "close")]);
}

/** Start one in-memory, per-session Claude API gateway on loopback. */
export async function startModelGateway({ provider = "claude", providerKey, memroAPIURL, memroAPIKey,
  sessionId = `claude:${crypto.randomUUID()}`, taskId = sessionId, machine = os.hostname(), project = "",
  providerURL = "https://api.anthropic.com", port = 0, localToken = crypto.randomBytes(24).toString("hex"),
  fetchImpl = fetch, heartbeatMs = 30_000 } = {}) {
  if (provider !== "claude" || typeof providerKey !== "string" || providerKey.length < 8 ||
      !memroAPIURL || typeof memroAPIKey !== "string" || !memroAPIKey || !sessionId) {
    throw new Error("A Claude provider key, Memro account, and session are required");
  }
  // Each launch is its own worker, even when a caller reuses MEMRO_SESSION_ID.
  const workerId = `gateway:${crypto.randomUUID()}`;
  let spentNanos = 0;
  let inFlightNanos = 0;
  let requests = 0;
  let capReached = false;
  let drainPending = false;
  const unreported = []; // spend reports to retry with their own event IDs
  let flushing = null;

  const api = async (route, body) => {
    const response = await fetchImpl(new URL(route, memroAPIURL), {
      method: "POST",
      headers: { authorization: `Bearer ${memroAPIKey}`, "content-type": "application/json", "x-session-id": sessionId },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    let data;
    try { data = await response.json(); } catch { data = {}; }
    return { response, data };
  };

  const registerWorker = async () => {
    const { response } = await api("/coordination/workers", { worker_id: workerId, machine,
      tools: [{ kind: "claude", model: "api-key", can_commit: true, sandbox: "local" }],
      repos: project ? [project] : [], slots_free: capReached ? 0 : 1 });
    if (!response.ok) throw new Error("Could not register the local model gateway as a worker");
  };
  // Retried until the server has it, so queued tasks move to other workers.
  const drain = async () => {
    if (!drainPending) return;
    try {
      const { response } = await api("/coordination/workers/budget", { worker_id: workerId, machine, session: sessionId,
        tool: "claude", slots_free: 0, remaining_quota_percent: 0 });
      if (response.ok) drainPending = false;
    } catch { /* retried on the next heartbeat or request */ }
  };
  const block = async () => {
    capReached = true;
    drainPending = true;
    await drain();
  };
  const flushReports = () => flushing ??= (async () => {
    while (unreported.length) {
      let report;
      try { report = await api("/coordination/spend/report", unreported[0]); } catch { return; }
      if (!report.response.ok && report.response.status !== 402) return;
      unreported.shift();
      if (report.response.status === 402 || report.data?.allowed === false) await block();
    }
  })().finally(() => { flushing = null; });
  const reportSpend = async (nanos, reservationId) => {
    spentNanos += nanos;
    requests++;
    unreported.push({ event_id: crypto.randomUUID(), reservation_id: reservationId, run_id: sessionId,
      task_id: taskId, project, amount_usd: nanos / 1e9 });
    await flushReports();
  };

  const handle = async (req, res) => {
    if (req.method === "GET" && req.url === "/health") return jsonResponse(res, 200, { ok: true });
    if (req.method === "GET" && req.url === "/stats" && req.headers.authorization === `Bearer ${localToken}`) {
      return jsonResponse(res, 200, { session_id: sessionId, spent_usd: spentNanos / 1e9, in_flight_usd: inFlightNanos / 1e9,
        unreported_usd: unreported.reduce((sum, event) => sum + event.amount_usd, 0), requests, cap_reached: capReached });
    }
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (req.method !== "POST" || pathname !== "/v1/messages" || req.headers["x-api-key"] !== localToken) {
      return jsonResponse(res, 404, { error: "not found" });
    }
    if (capReached) {
      await drain();
      return jsonResponse(res, 402, { error: "Memro spend cap reached; this session is drain-only." });
    }
    await flushReports();
    if (unreported.length) return jsonResponse(res, 503, { error: "Memro has not recorded earlier spend yet; request blocked." });
    const raw = await readRequest(req);
    if (!raw) return jsonResponse(res, 413, { error: "Model request is too large." });
    let requestBody;
    try { requestBody = JSON.parse(raw.toString("utf8")); } catch { return jsonResponse(res, 400, { error: "Invalid model request." }); }
    const model = typeof requestBody.model === "string" ? requestBody.model : "";
    const maxTokens = requestBody.max_tokens;
    if (!model || model.length > 128 || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 1_000_000) {
      return jsonResponse(res, 400, { error: "Model request cannot be safely metered." });
    }
    // Cloud gateway's conservative bound: one input token per JSON byte,
    // plus the caller's full output ceiling.
    const estimatedNanos = estimateModelCostNanos(provider, model, Buffer.byteLength(raw) + 8, maxTokens);
    if (estimatedNanos == null || estimatedNanos <= 0) {
      return jsonResponse(res, 402, { error: "This model has no safe spend estimate; request blocked." });
    }
    // The reservation holds the estimate against every cap, so gateways on
    // other machines can't spend the same remaining budget meanwhile.
    const reservationId = crypto.randomUUID();
    let reserved;
    try {
      reserved = await api("/coordination/spend/reserve", { reservation_id: reservationId, run_id: sessionId, task_id: taskId,
        project, amount_usd: estimatedNanos / 1e9, ttl_seconds: RESERVATION_TTL_SECONDS });
    } catch {
      return jsonResponse(res, 503, { error: "Memro spend check unavailable; request blocked." });
    }
    if (reserved.response.status === 402 || reserved.data?.allowed === false) {
      await block();
      return jsonResponse(res, 402, { error: "Memro spend cap reached; this session is drain-only." });
    }
    if (!reserved.response.ok || reserved.data?.allowed !== true) {
      return jsonResponse(res, 503, { error: "Memro spend check unavailable; request blocked." });
    }
    // An unsent release just expires with its TTL.
    const release = () => api("/coordination/spend/release", { reservation_id: reservationId }).catch(() => {});

    inFlightNanos += estimatedNanos;
    try {
      const upstreamHeaders = new Headers();
      upstreamHeaders.set("x-api-key", providerKey);
      upstreamHeaders.set("anthropic-version", req.headers["anthropic-version"] || "2023-06-01");
      if (req.headers["anthropic-beta"]) upstreamHeaders.set("anthropic-beta", req.headers["anthropic-beta"]);
      upstreamHeaders.set("content-type", "application/json");
      if (req.headers.accept) upstreamHeaders.set("accept", req.headers.accept);
      const clientGone = new AbortController();
      res.once("close", () => { if (!res.writableFinished) clientGone.abort(); });
      let upstream;
      try {
        upstream = await fetchImpl(new URL("/v1/messages", providerURL), {
          method: "POST", headers: upstreamHeaders, body: raw,
          signal: AbortSignal.any([clientGone.signal, AbortSignal.timeout(10 * 60_000)]),
        });
      } catch {
        await release();
        return jsonResponse(res, 502, { error: "Model provider unavailable." });
      }
      const safeHeaders = new Set(["content-type", "request-id", "anthropic-organization-id", "retry-after"]);
      for (const [name, value] of upstream.headers) if (safeHeaders.has(name.toLowerCase())) res.setHeader(name, value);
      res.statusCode = upstream.status;
      if (upstream.status < 200 || upstream.status >= 300) { // the provider doesn't bill failed requests
        await release();
        res.end(await upstream.text().catch(() => ""));
        return;
      }
      const meter = usageMeter((upstream.headers.get("content-type") || "").includes("text/event-stream"));
      try {
        for await (const chunk of upstream.body || []) {
          meter.push(chunk);
          await send(res, chunk);
        }
      } catch { /* the client or provider dropped; billed at the estimate below */ }
      const usage = meter.finish();
      await reportSpend((usage && priceClaudeUsage(model, usage)) ?? estimatedNanos, reservationId);
      res.end();
    } finally {
      inFlightNanos -= estimatedNanos;
    }
  };
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => jsonResponse(res, 500, { error: "Local model gateway error." }));
  });
  await registerWorker();
  const heartbeat = setInterval(() => {
    registerWorker().catch(() => {});
    drain();
    flushReports();
  }, heartbeatMs);
  heartbeat.unref?.();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port }, resolve);
  });
  const address = server.address();
  const stats = () => ({ sessionId, spentUSD: spentNanos / 1e9, inFlightUSD: inFlightNanos / 1e9,
    unreportedUSD: unreported.reduce((sum, event) => sum + event.amount_usd, 0), requests, capReached });
  return {
    server, sessionId, workerId, localToken, baseURL: `http://127.0.0.1:${address.port}`,
    stats: async () => stats(),
    close: async () => {
      clearInterval(heartbeat);
      await flushReports();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Run one Claude Code process with its real API key held only in this gateway. */
export async function runWithModelGateway({ command, args = [], providerKey = process.env.ANTHROPIC_API_KEY,
  memroAPIURL, memroAPIKey, project = "", env = process.env, spawnImpl = spawn, fetchImpl = fetch } = {}) {
  if (!command) throw new Error("Usage: memro local gateway -- claude [arguments...]");
  const sessionId = env.MEMRO_SESSION_ID?.startsWith("claude:")
    ? env.MEMRO_SESSION_ID : `claude:${crypto.randomUUID()}`;
  const gateway = await startModelGateway({ providerKey, memroAPIURL, memroAPIKey, project, sessionId,
    taskId: env.MEMRO_TASK_ID || sessionId, fetchImpl });
  const childEnv = { ...env, MEMRO_SESSION_ID: sessionId,
    ANTHROPIC_BASE_URL: gateway.baseURL, ANTHROPIC_API_KEY: gateway.localToken };
  delete childEnv.ANTHROPIC_AUTH_TOKEN;
  delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
  const child = spawnImpl(command, args, { cwd: process.cwd(), env: childEnv, stdio: "inherit" });
  let code;
  let signal;
  try {
    [code, signal] = await once(child, "exit");
  } finally {
    await gateway.close(); // sends any spend still unreported
  }
  return { code: typeof code === "number" ? code : (signal ? 1 : 0), sessionId: gateway.sessionId, stats: await gateway.stats() };
}

/** CLI entry point kept separate from the main installer/client registry. */
export async function runModelGatewayCLI(argv, { env = process.env, home = env.MEMRO_HOME || os.homedir(),
  run = runWithModelGateway, out = console.log } = {}) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (args[0] === "--help" || args[0] === "-h") {
    out("Usage: memro local gateway -- claude [arguments...]\n\nRuns Claude Code through a local API-key gateway. Set ANTHROPIC_API_KEY in this process.");
    return 0;
  }
  const [command, ...commandArgs] = args;
  if (!command) throw new Error("Usage: npx memro-cli local gateway -- claude [arguments...]");
  if (path.basename(command) !== "claude") throw new Error("The local spend gateway currently supports Claude Code (`claude`) only.");
  const providerKey = env.ANTHROPIC_API_KEY;
  if (!providerKey) throw new Error("Set ANTHROPIC_API_KEY for the gateway process; it is replaced with a local token in Claude Code.");
  const credentials = readCredentials(path.join(home, ".memro", "credentials.json"));
  if (!credentials?.api_key || !credentials?.api_url) throw new Error("Connect this machine to a Memro account before using spend caps.");
  const result = await run({ command, args: commandArgs, providerKey, memroAPIURL: credentials.api_url,
    memroAPIKey: credentials.api_key, project: projectOf(process.cwd()), env });
  const unreported = result.stats.unreportedUSD ? ` ($${result.stats.unreportedUSD.toFixed(6)} not yet recorded by Memro)` : "";
  out(`\nSession ${result.sessionId} · spend $${result.stats.spentUSD.toFixed(6)}${unreported}`);
  return result.code;
}
