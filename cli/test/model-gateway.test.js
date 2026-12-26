// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateModelCostNanos, parseModelUsage, priceClaudeUsage, runModelGatewayCLI, runWithModelGateway, startModelGateway,
  usageMeter } from "../src/model-gateway.js";

test("Claude usage pricing matches the conservative cloud gateway rates", () => {
  assert.equal(estimateModelCostNanos("claude", "claude-sonnet-4", 1_000_000, 1_000_000), 90_000_000_000);
  assert.equal(estimateModelCostNanos("claude", "claude-sonnet-4", 100, 25), 3_375_000);
});

test("model gateway refuses to price unknown models or invalid token counts", () => {
  assert.equal(estimateModelCostNanos("claude", "custom-model", 100, 10), null);
  assert.equal(estimateModelCostNanos("claude", "claude-sonnet-4", -1, 10), null);
  assert.equal(estimateModelCostNanos("claude", "claude-sonnet-4", 10, 1_000_000_001), null);
});

test("usage parser combines Anthropic streaming input and output counts", () => {
  const body = [
    'event: message_start\ndata: {"message":{"usage":{"input_tokens":77}}}',
    'event: message_delta\ndata: {"usage":{"output_tokens":19}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ].join("\n\n");
  assert.deepEqual(parseModelUsage("claude", body), { inputTokens: 77, outputTokens: 19, cacheWriteTokens: 0,
    cacheWrite1hTokens: 0, cacheReadTokens: 0, webSearchRequests: 0 });
});

test("usage parser fails closed when a successful response has no usage", () => {
  assert.equal(parseModelUsage("claude", '{"type":"message","content":[]}'), null);
  assert.equal(parseModelUsage("claude", 'data: {"usage":{"input_tokens":0,"output_tokens":0}}'), null);
});

test("gateway preflights, forwards with its provider key, and reports exact usage by session", async (t) => {
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/coordination/workers") || String(url).endsWith("/coordination/workers/budget")) return new Response("{}", { status: 200 });
    if (String(url).endsWith("/coordination/spend/reserve")) return new Response(JSON.stringify({ allowed: true }), { status: 200 });
    if (String(url).endsWith("/coordination/spend/report")) return new Response(JSON.stringify({ allowed: true }), { status: 200 });
    assert.equal(String(url), "https://provider.test/v1/messages");
    assert.equal(new Headers(init.headers).get("x-api-key"), "provider-secret-key");
    return new Response('event: message_start\ndata: {"message":{"usage":{"input_tokens":77}}}\n\nevent: message_delta\ndata: {"usage":{"output_tokens":19}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const gateway = await startModelGateway({
    providerKey: "provider-secret-key", memroAPIURL: "https://memro.test", memroAPIKey: "memro-secret-key",
    sessionId: "claude:session-1", providerURL: "https://provider.test", fetchImpl: fakeFetch,
  });
  t.after(() => gateway.close());

  const response = await fetch(`${gateway.baseURL}/v1/messages`, {
    method: "POST", headers: { "x-api-key": gateway.localToken, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4", max_tokens: 512, messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /message_delta/);
  const check = calls.find((call) => call.url.endsWith("/coordination/spend/reserve"));
  const report = calls.find((call) => call.url.endsWith("/coordination/spend/report"));
  assert.ok(check);
  const reported = JSON.parse(report.init.body);
  assert.equal(reported.run_id, "claude:session-1");
  assert.equal(reported.task_id, "claude:session-1");
  assert.equal(reported.reservation_id, JSON.parse(check.init.body).reservation_id, "the report settles the reservation");
  assert.equal(reported.amount_usd, priceClaudeUsage("claude-sonnet-4", { inputTokens: 77, outputTokens: 19, cacheWriteTokens: 0,
    cacheWrite1hTokens: 0, cacheReadTokens: 0, webSearchRequests: 0 }) / 1e9);
  assert.equal((await gateway.stats()).spentUSD, reported.amount_usd);
});

test("gateway refuses a request before provider traffic when spend check denies it", async (t) => {
  let providerCalls = 0;
  const urls = [];
  const fakeFetch = async (url) => {
    urls.push(String(url));
    if (String(url).endsWith("/coordination/workers") || String(url).endsWith("/coordination/workers/budget")) return new Response("{}", { status: 200 });
    if (String(url).endsWith("/coordination/spend/reserve")) return new Response(JSON.stringify({ allowed: false }), { status: 402 });
    providerCalls++;
    return new Response('{}');
  };
  const gateway = await startModelGateway({
    providerKey: "provider-secret-key", memroAPIURL: "https://memro.test", memroAPIKey: "memro-secret-key",
    sessionId: "claude:capped", providerURL: "https://provider.test", fetchImpl: fakeFetch,
  });
  t.after(() => gateway.close());
  const response = await fetch(`${gateway.baseURL}/v1/messages`, {
    method: "POST", headers: { "x-api-key": gateway.localToken, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4", max_tokens: 512, messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(response.status, 402);
  assert.equal(providerCalls, 0);
  assert.ok(urls.some((url) => url.endsWith("/coordination/workers/budget")), "cap report drains the worker");
  assert.equal((await gateway.stats()).capReached, true);
});

test("gateway fails closed without treating spend API errors as a cap", async (t) => {
  let providerCalls = 0;
  const fakeFetch = async (url) => {
    if (String(url).endsWith("/coordination/workers") || String(url).endsWith("/coordination/workers/budget")) return new Response("{}", { status: 200 });
    if (String(url).endsWith("/coordination/spend/reserve")) return new Response("{}", { status: 500 });
    providerCalls++;
    return new Response("{}");
  };
  const gateway = await startModelGateway({
    providerKey: "provider-secret-key", memroAPIURL: "https://memro.test", memroAPIKey: "memro-secret-key",
    sessionId: "claude:api-error", providerURL: "https://provider.test", fetchImpl: fakeFetch,
  });
  t.after(() => gateway.close());
  const response = await fetch(`${gateway.baseURL}/v1/messages`, {
    method: "POST", headers: { "x-api-key": gateway.localToken, "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4", max_tokens: 512, messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(response.status, 503);
  assert.equal(providerCalls, 0);
  assert.equal((await gateway.stats()).capReached, false);
});

test("gateway wrapper gives Claude only a local token and a stable Memro session", async () => {
  let launched;
  const env = { ANTHROPIC_API_KEY: "provider-secret-key", ANTHROPIC_AUTH_TOKEN: "subscription-token", OTHER: "kept" };
  const result = await runWithModelGateway({
    command: "claude", args: ["--version"], env, memroAPIURL: "https://memro.test", memroAPIKey: "memro-secret-key",
    spawnImpl: (command, args, options) => {
      launched = { command, args, env: options.env };
      const child = new EventEmitter();
      setImmediate(() => child.emit("exit", 0, null));
      return child;
    },
    providerKey: env.ANTHROPIC_API_KEY,
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  assert.equal(launched.command, "claude");
  assert.deepEqual(launched.args, ["--version"]);
  assert.notEqual(launched.env.ANTHROPIC_API_KEY, "provider-secret-key");
  assert.equal(launched.env.ANTHROPIC_API_KEY.length, 48);
  assert.equal(launched.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.match(launched.env.MEMRO_SESSION_ID, /^claude:[0-9a-f-]{36}$/);
  assert.equal(result.sessionId, launched.env.MEMRO_SESSION_ID);
  assert.equal(result.code, 0);
});

test("local gateway CLI reads Memro credentials and passes only the provider key to its gateway", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-gateway-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ api_url: "https://api.test", api_key: "memro-key" }));
  let received;
  let output = "";
  const code = await runModelGatewayCLI(["--", "claude", "--version"], {
    env: { MEMRO_HOME: home, ANTHROPIC_API_KEY: "provider-secret-key" },
    run: async (options) => { received = options; return { code: 0, sessionId: "claude:session", stats: { spentUSD: 0.00125 } }; },
    out: (line) => { output = line; },
  });
  assert.equal(code, 0);
  assert.equal(received.command, "claude");
  assert.deepEqual(received.args, ["--version"]);
  assert.equal(received.memroAPIURL, "https://api.test");
  assert.equal(received.memroAPIKey, "memro-key");
  assert.equal(received.providerKey, "provider-secret-key");
  assert.match(output, /spend \$0\.001250/);
  assert.doesNotMatch(output, /provider-secret-key|memro-key/);
});

test("local gateway CLI explains its supported command and refuses other providers", async () => {
  let help = "";
  assert.equal(await runModelGatewayCLI(["--help"], { out: (text) => { help = text; } }), 0);
  assert.match(help, /claude \[arguments\.\.\.\]/);
  await assert.rejects(() => runModelGatewayCLI(["codex"], { env: {} }), /Claude Code.*only/);
});

const usage = (counts) => ({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0,
  cacheReadTokens: 0, webSearchRequests: 0, ...counts });

test("actual spend uses each model's own rates, including cache writes, cache reads and web searches", () => {
  // Sonnet 4.5: $3 in, $15 out, $0.30 cache read, 1.25x/2x input for 5-minute/1-hour writes.
  assert.equal(priceClaudeUsage("claude-sonnet-4-5-20250929", usage({ inputTokens: 1_000_000 })), 3e9);
  assert.equal(priceClaudeUsage("claude-sonnet-4-5", usage({ cacheReadTokens: 1_000_000 })), 0.3e9);
  assert.equal(priceClaudeUsage("claude-sonnet-4-5", usage({ cacheWriteTokens: 2_000_000, cacheWrite1hTokens: 1_000_000 })), 3.75e9 + 6e9);
  assert.equal(priceClaudeUsage("claude-opus-5-5", usage({ inputTokens: 1_000_000, outputTokens: 1_000_000 })), 24e9);
  assert.equal(priceClaudeUsage("claude-haiku-5-5", usage({ inputTokens: 200_000 })), 0.1e9, "the long-prompt tier");
  assert.equal(priceClaudeUsage("claude-sonnet-5-5", usage({ webSearchRequests: 3 })), 30_000_000);
  assert.equal(priceClaudeUsage("claude-someday-9", usage({ inputTokens: 1_000_000 })), 15e9, "unlisted models get the highest rate");
  assert.equal(priceClaudeUsage("claude-sonnet-4-5", usage({ inputTokens: -1 })), null);
});

test("usage meter reads SSE usage across chunk splits and past long text deltas", () => {
  const meter = usageMeter(true);
  const text = `event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":900,"cache_creation_input_tokens":40,"cache_creation":{"ephemeral_1h_input_tokens":10}}}}\n\n` +
    `data: {"type":"content_block_delta","delta":{"text":"${"é".repeat(700_000)}"}}\n\n` +
    `event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":31,"server_tool_use":{"web_search_requests":2}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`;
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length; at += 4093) meter.push(bytes.subarray(at, at + 4093)); // splits inside characters
  assert.deepEqual(meter.finish(), usage({ inputTokens: 5, outputTokens: 31, cacheReadTokens: 900, cacheWriteTokens: 40,
    cacheWrite1hTokens: 10, webSearchRequests: 2 }));

  const cut = usageMeter(true);
  cut.push(Buffer.from('data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n'));
  assert.equal(cut.finish(), null, "a stream that never finished has no trusted usage");
});

/** A fake Memro API plus provider. `routes` overrides Memro routes by suffix; `provider` answers the model call. */
function fakeServices({ routes = {}, provider }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const route = new URL(String(url)).pathname;
    calls.push({ route, body: init.body ? JSON.parse(init.body) : undefined });
    if (route === "/v1/messages") return provider(init);
    if (routes[route]) return routes[route](calls.at(-1).body);
    return new Response(JSON.stringify({ allowed: true }), { status: 200 });
  };
  return { calls, fetchImpl, of: (route) => calls.filter((call) => call.route === route) };
}
const finished = () => new Response('data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n' +
  'data: {"type":"message_delta","usage":{"output_tokens":2}}\n\ndata: {"type":"message_stop"}\n\n', { headers: { "content-type": "text/event-stream" } });
const ask = (gateway, init = {}) => fetch(`${gateway.baseURL}/v1/messages`, {
  method: "POST", headers: { "x-api-key": gateway.localToken, "content-type": "application/json" },
  body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }), ...init,
});
const start = (fetchImpl, extra = {}) => startModelGateway({ providerKey: "provider-secret-key", memroAPIURL: "https://memro.test",
  memroAPIKey: "memro-secret-key", sessionId: "claude:s", providerURL: "https://provider.test", fetchImpl, ...extra });

test("a failed spend report is kept, blocks new requests, and is retried with the same event ID", async (t) => {
  let reportOK = false;
  const services = fakeServices({ provider: finished,
    routes: { "/coordination/spend/report": () => new Response(JSON.stringify({ allowed: true }), { status: reportOK ? 200 : 500 }) } });
  const gateway = await start(services.fetchImpl, { taskId: "tsk_7", project: "atlas" });
  t.after(() => gateway.close());
  assert.equal((await ask(gateway)).status, 200);
  assert.ok((await gateway.stats()).unreportedUSD > 0);
  assert.equal((await ask(gateway)).status, 503, "unrecorded spend blocks the next request");
  reportOK = true;
  assert.equal((await ask(gateway)).status, 200);
  const reports = services.of("/coordination/spend/report");
  assert.equal(reports[0].body.event_id, reports[2].body.event_id, "the retry reuses the event ID");
  assert.equal(reports[0].body.task_id, "tsk_7");
  assert.equal(reports[0].body.project, "atlas");
  assert.equal((await gateway.stats()).unreportedUSD, 0);
});

test("an unfinished stream is billed at its estimate, and a provider error releases the reservation", async (t) => {
  let fail = false;
  const services = fakeServices({ provider: () => fail ? new Response('{"error":{}}', { status: 529 })
    : new Response('data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n', { headers: { "content-type": "text/event-stream" } }) });
  const gateway = await start(services.fetchImpl);
  t.after(() => gateway.close());
  await (await ask(gateway)).text();
  const [reserve] = services.of("/coordination/spend/reserve");
  assert.equal(services.of("/coordination/spend/report")[0].body.amount_usd, reserve.body.amount_usd);
  fail = true;
  assert.equal((await ask(gateway)).status, 529);
  assert.equal(services.of("/coordination/spend/release")[0].body.reservation_id, services.of("/coordination/spend/reserve")[1].body.reservation_id);
});

test("a client that disconnects mid-stream stops the provider call and is still billed", async (t) => {
  const services = fakeServices({ provider: (init) => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":"ping"}\n\n')); },
    pull: () => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
  }), { headers: { "content-type": "text/event-stream" } }) });
  const gateway = await start(services.fetchImpl);
  t.after(() => gateway.close());
  const client = new AbortController();
  const response = await ask(gateway, { signal: client.signal });
  await response.body.getReader().read();
  client.abort();
  for (let i = 0; i < 100 && !services.of("/coordination/spend/report").length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(services.of("/coordination/spend/report").length, 1);
});

test("a failed drain is retried, and a capped gateway advertises no free slots", async (t) => {
  let drainOK = false;
  const services = fakeServices({ provider: finished, routes: {
    "/coordination/spend/reserve": () => new Response(JSON.stringify({ allowed: false }), { status: 402 }),
    "/coordination/workers/budget": () => new Response("{}", { status: drainOK ? 200 : 500 }),
  } });
  const gateway = await start(services.fetchImpl, { heartbeatMs: 20 });
  t.after(() => gateway.close());
  assert.equal((await ask(gateway)).status, 402);
  drainOK = true;
  assert.equal((await ask(gateway)).status, 402);
  assert.equal(services.of("/coordination/workers/budget").length, 2);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(services.of("/coordination/workers/budget").length, 2, "no more drains once one is recorded");
  assert.equal(services.of("/coordination/workers").at(-1).body.slots_free, 0);
  assert.match(services.of("/coordination/workers")[0].body.worker_id, /^gateway:[0-9a-f-]{36}$/);
});
