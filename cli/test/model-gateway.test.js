// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateModelCostNanos, parseModelUsage, runModelGatewayCLI, runWithModelGateway, startModelGateway } from "../src/model-gateway.js";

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
  ].join("\n\n");
  assert.deepEqual(parseModelUsage("claude", body), { inputTokens: 77, outputTokens: 19 });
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
    if (String(url).endsWith("/coordination/spend/check")) return new Response(JSON.stringify({ allowed: true }), { status: 200 });
    if (String(url).endsWith("/coordination/spend/report")) return new Response(JSON.stringify({ allowed: true }), { status: 200 });
    assert.equal(String(url), "https://provider.test/v1/messages");
    assert.equal(new Headers(init.headers).get("x-api-key"), "provider-secret-key");
    return new Response('event: message_start\ndata: {"message":{"usage":{"input_tokens":77}}}\n\nevent: message_delta\ndata: {"usage":{"output_tokens":19}}\n\n', {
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
  const check = calls.find((call) => call.url.endsWith("/coordination/spend/check"));
  const report = calls.find((call) => call.url.endsWith("/coordination/spend/report"));
  assert.ok(check);
  const reported = JSON.parse(report.init.body);
  assert.equal(reported.run_id, "claude:session-1");
  assert.equal(reported.task_id, "claude:session-1");
  assert.equal(reported.amount_usd, estimateModelCostNanos("claude", "claude-sonnet-4", 77, 19) / 1e9);
  assert.equal((await gateway.stats()).spentUSD, reported.amount_usd);
});

test("gateway refuses a request before provider traffic when spend check denies it", async (t) => {
  let providerCalls = 0;
  const urls = [];
  const fakeFetch = async (url) => {
    urls.push(String(url));
    if (String(url).endsWith("/coordination/workers") || String(url).endsWith("/coordination/workers/budget")) return new Response("{}", { status: 200 });
    if (String(url).endsWith("/coordination/spend/check")) return new Response(JSON.stringify({ allowed: false }), { status: 402 });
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
    if (String(url).endsWith("/coordination/spend/check")) return new Response("{}", { status: 500 });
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
  assert.match(output, /exact spend \$0\.001250/);
  assert.doesNotMatch(output, /provider-secret-key|memro-key/);
});

test("local gateway CLI explains its supported command and refuses other providers", async () => {
  let help = "";
  assert.equal(await runModelGatewayCLI(["--help"], { out: (text) => { help = text; } }), 0);
  assert.match(help, /claude \[arguments\.\.\.\]/);
  await assert.rejects(() => runModelGatewayCLI(["codex"], { env: {} }), /Claude Code.*only/);
});
