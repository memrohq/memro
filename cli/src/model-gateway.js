// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "./child.js";
import { readCredentials } from "./keychain.js";

const MAX_REQUEST_BYTES = 20 << 20;
const MAX_USAGE_BYTES = 1 << 20;

/** Conservative token rates shared with memro-cloud's task model gateway. */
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

/** Read usage from standard JSON or provider SSE frames. Missing usage fails closed. */
export function parseModelUsage(provider, body) {
  let inputTokens = 0;
  let outputTokens = 0;
  const parse = (text) => {
    let root;
    try { root = JSON.parse(text); } catch { return; }
    if (root?.response && typeof root.response === "object") root = root.response;
    const usage = root?.usage || root?.message?.usage;
    if (!usage || typeof usage !== "object") return;
    const input = Number(usage.input_tokens ?? usage.prompt_tokens);
    const output = Number(usage.output_tokens ?? usage.completion_tokens);
    if (Number.isSafeInteger(input) && input >= 0) inputTokens = Math.max(inputTokens, input);
    if (Number.isSafeInteger(output) && output >= 0) outputTokens = Math.max(outputTokens, output);
  };
  const text = Buffer.isBuffer(body) ? body.toString("utf8") : String(body || "");
  if (/^\s*data:/m.test(text)) {
    for (const line of text.split(/\r?\n/)) {
      const data = line.trim().replace(/^data:\s*/, "");
      if (data && data !== "[DONE]") parse(data);
    }
  } else {
    parse(text);
  }
  if (!(["claude", "codex"].includes(provider)) || inputTokens + outputTokens === 0) return null;
  return { inputTokens, outputTokens };
}

function jsonResponse(res, status, body) {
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

/** Start one in-memory, per-session Claude API gateway on loopback. */
export async function startModelGateway({ provider = "claude", providerKey, memroAPIURL, memroAPIKey,
  sessionId = `claude:${crypto.randomUUID()}`, machine = os.hostname(), project = "", providerURL = "https://api.anthropic.com", port = 0,
  localToken = crypto.randomBytes(24).toString("hex"), fetchImpl = fetch } = {}) {
  if (provider !== "claude" || typeof providerKey !== "string" || providerKey.length < 8 ||
      !memroAPIURL || typeof memroAPIKey !== "string" || !memroAPIKey || !sessionId) {
    throw new Error("A Claude provider key, Memro account, and session are required");
  }
  let spentNanos = 0;
  let inFlightNanos = 0;
  let requests = 0;
  let capReached = false;
  let accountingFailed = false;
  let queue = Promise.resolve();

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
    const { response } = await api("/coordination/workers", { worker_id: sessionId, machine,
      tools: [{ kind: "claude", model: "api-key", can_commit: true, sandbox: "local" }],
      repos: project ? [project] : [], slots_free: 1 });
    if (!response.ok) throw new Error("Could not register the local model gateway as a worker");
  };
  const drainWorker = async () => {
    try {
      await api("/coordination/workers/budget", { worker_id: sessionId, machine, session: sessionId,
        tool: "claude", slots_free: 0, remaining_quota_percent: 0 });
    } catch { /* the spend cap still blocks model traffic if reporting the drain is unavailable */ }
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") return jsonResponse(res, 200, { ok: true });
    if (req.method === "GET" && req.url === "/stats" && req.headers.authorization === `Bearer ${localToken}`) {
      return jsonResponse(res, 200, { session_id: sessionId, spent_usd: spentNanos / 1e9,
        in_flight_usd: inFlightNanos / 1e9, requests, cap_reached: capReached || accountingFailed });
    }
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    if (req.method !== "POST" || pathname !== "/v1/messages" || req.headers["x-api-key"] !== localToken) {
      return jsonResponse(res, 404, { error: "not found" });
    }

    let release;
    const previous = queue;
    queue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      if (capReached || accountingFailed) return jsonResponse(res, 402, { error: "Memro spend cap reached; this session is drain-only." });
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
      const estimatedInput = Buffer.byteLength(raw) + 8;
      const estimatedNanos = estimateModelCostNanos(provider, model, estimatedInput, maxTokens);
      if (estimatedNanos == null || estimatedNanos <= 0) {
        return jsonResponse(res, 402, { error: "This model has no safe spend estimate; request blocked." });
      }
      inFlightNanos = estimatedNanos;
      let check;
      try {
        check = await api("/coordination/spend/check", { run_id: sessionId, task_id: sessionId,
          project, amount_usd: estimatedNanos / 1e9 });
      } catch {
        return jsonResponse(res, 503, { error: "Memro spend check unavailable; request blocked." });
      }
      if (check.response.status === 402 || check.data?.allowed === false) {
        capReached = true;
        await drainWorker();
        return jsonResponse(res, 402, { error: "Memro spend cap reached; this session is drain-only." });
      }
      if (!check.response.ok || check.data?.allowed !== true) {
        return jsonResponse(res, 503, { error: "Memro spend check unavailable; request blocked." });
      }

      const upstreamHeaders = new Headers();
      upstreamHeaders.set("x-api-key", providerKey);
      upstreamHeaders.set("anthropic-version", req.headers["anthropic-version"] || "2023-06-01");
      if (req.headers["anthropic-beta"]) upstreamHeaders.set("anthropic-beta", req.headers["anthropic-beta"]);
      upstreamHeaders.set("content-type", "application/json");
      if (req.headers.accept) upstreamHeaders.set("accept", req.headers.accept);
      let upstream;
      try {
        upstream = await fetchImpl(new URL("/v1/messages", providerURL), {
          method: "POST", headers: upstreamHeaders, body: raw, signal: AbortSignal.timeout(10 * 60_000),
        });
      } catch {
        return jsonResponse(res, 502, { error: "Model provider unavailable." });
      }
      const safeHeaders = new Set(["content-type", "request-id", "anthropic-organization-id", "retry-after"]);
      for (const [name, value] of upstream.headers) if (safeHeaders.has(name.toLowerCase())) res.setHeader(name, value);
      res.statusCode = upstream.status;
      if (upstream.status < 200 || upstream.status >= 300) {
        const errorBody = await upstream.text();
        res.end(errorBody);
        return;
      }
      const captured = [];
      let capturedSize = 0;
      let overflow = false;
      if (!upstream.body) {
        accountingFailed = true;
        res.end();
        return;
      }
      for await (const chunk of upstream.body) {
        if (capturedSize + chunk.length <= MAX_USAGE_BYTES) {
          captured.push(Buffer.from(chunk));
          capturedSize += chunk.length;
        } else {
          overflow = true;
        }
        if (!res.write(chunk)) await once(res, "drain");
      }
      const usage = overflow ? null : parseModelUsage(provider, Buffer.concat(captured));
      if (!usage) {
        accountingFailed = true;
        res.end();
        return;
      }
      const actualNanos = estimateModelCostNanos(provider, model, usage.inputTokens, usage.outputTokens);
      if (actualNanos == null) {
        accountingFailed = true;
        res.end();
        return;
      }
      try {
        const report = await api("/coordination/spend/report", { event_id: crypto.randomUUID(), run_id: sessionId,
          task_id: sessionId, project, amount_usd: actualNanos / 1e9 });
        if (!report.response.ok && report.response.status !== 402) throw new Error("spend report failed");
        spentNanos += actualNanos;
        requests++;
        if (report.data?.allowed === false || report.response.status === 402) {
          capReached = true;
          await drainWorker();
        }
      } catch {
        accountingFailed = true;
        await drainWorker();
      } finally {
        inFlightNanos = 0;
      }
      res.end();
    } finally {
      inFlightNanos = 0;
      release();
    }
  });
  await registerWorker();
  const heartbeat = setInterval(() => { registerWorker().catch(() => {}); }, 30_000);
  heartbeat.unref?.();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port }, resolve);
  });
  const address = server.address();
  return {
    server, sessionId, localToken, baseURL: `http://127.0.0.1:${address.port}`,
    stats: async () => ({ sessionId, spentUSD: spentNanos / 1e9, inFlightUSD: inFlightNanos / 1e9,
      requests, capReached: capReached || accountingFailed }),
    close: () => { clearInterval(heartbeat); return new Promise((resolve) => server.close(resolve)); },
  };
}

/** Run one Claude Code process with its real API key held only in this gateway. */
export async function runWithModelGateway({ command, args = [], providerKey = process.env.ANTHROPIC_API_KEY,
  memroAPIURL, memroAPIKey, project = "", env = process.env, spawnImpl = spawn, fetchImpl = fetch } = {}) {
  if (!command) throw new Error("Usage: memro local gateway -- claude [arguments...]");
  const sessionId = env.MEMRO_SESSION_ID?.startsWith("claude:")
    ? env.MEMRO_SESSION_ID : `claude:${crypto.randomUUID()}`;
  const gateway = await startModelGateway({ providerKey, memroAPIURL, memroAPIKey, project, sessionId, fetchImpl });
  const childEnv = { ...env, MEMRO_SESSION_ID: sessionId,
    ANTHROPIC_BASE_URL: gateway.baseURL, ANTHROPIC_API_KEY: gateway.localToken };
  delete childEnv.ANTHROPIC_AUTH_TOKEN;
  delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
  const child = spawnImpl(command, args, { cwd: process.cwd(), env: childEnv, stdio: "inherit" });
  try {
    const [code, signal] = await once(child, "exit");
    return { code: typeof code === "number" ? code : (signal ? 1 : 0), sessionId: gateway.sessionId,
      stats: await gateway.stats() };
  } finally {
    await gateway.close();
  }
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
    memroAPIKey: credentials.api_key, project: "", env });
  out(`\nSession ${result.sessionId} · exact spend $${result.stats.spentUSD.toFixed(6)}`);
  return result.code;
}
