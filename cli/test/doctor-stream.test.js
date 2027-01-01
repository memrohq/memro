// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { tempDir } from "../test-support/temp.js";
import { checkServer, diagnose, hookHealth, readServer } from "../src/doctor.js";

async function listen(t, respond) {
  const server = createServer((req, res) => { req.resume(); respond(res); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return "http://127.0.0.1:" + server.address().port;
}

test("doctor stops on its own complete SSE event without waiting for the server to close", async t => {
  let closed;
  const url = await listen(t, res => {
    closed = once(res, "close", { signal: AbortSignal.timeout(4000) });
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    res.write(': keepalive\r\n\r\ndata: {"method":"progress"}\n\ndata: {"id":2,"result":{"tools":[]}}\n\n');
    res.write('event: message\r\ndata: {"id":1,\r\ndata: "result":{"tools":[{"name":"recall"}]}}\r\n\r');
    setImmediate(() => res.write('\ndata: {"method":"another"}\n\n'));
  });
  const result = await checkServer(url, "test");
  assert.deepEqual(result, { ok: true, tools: 1, projectMemory: true });
  await closed;
});

test("doctor handles JSON, replies interrupted after headers, and invalid URLs without exposing credentials", async t => {
  const ok = await listen(t, res => res.end('{"id":1,"result":{"tools":[{"name":"remember"}]}}'));
  assert.deepEqual(await checkServer(ok, "test"), { ok: true, tools: 1, projectMemory: false });
  const interrupted = await listen(t, res => {
    res.writeHead(200, { "content-length": 100 });
    res.write("private server error");
    setImmediate(() => res.destroy());
  });
  for (const url of [interrupted, "invalid private server address"]) {
    const result = await checkServer(url, "test-secret");
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /private|test-secret|undefined/);
  }
});

test("doctor accepts an unlabeled SSE reply at EOF and rejects unmatched IDs and oversized bodies", async t => {
  const url = await listen(t, res => res.end('data: {"id":1,"result":{"tools":[]}}'));
  assert.equal((await checkServer(url, "test")).ok, true);
  const wrong = await listen(t, res => res.end('{"id":2,"result":{"tools":[]}}'));
  const huge = await listen(t, res => res.end('{"id":1,"result":{"tools":[]}}' + " ".repeat(2 * 1024 * 1024)));
  for (const endpoint of [wrong, huge]) assert.equal((await checkServer(endpoint, "test")).ok, false);
});

function client(file, id = "sample") {
  return { id, file: () => file, supportsScope: () => false, rules: () => null };
}

test("doctor checks different servers in parallel and preserves config order and probe deduplication", async () => {
  const home = tempDir("memro-doctor-parallel-");
  const clients = ["one", "two", "one"].map((host, i) => {
    const file = path.join(home, i + ".json");
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { memro: {
      url: "https://" + host + ".test", headers: { Authorization: "Bearer test" },
    } } }));
    return client(file);
  });
  let calls = 0, finishFirst;
  const rows = await diagnose(clients, { cwd: home, check(url) {
    calls++;
    if (url.includes("one")) return new Promise(resolve => { finishFirst = resolve; });
    finishFirst({ ok: true, tools: 1 });
    return { ok: true, tools: 2 };
  } });
  assert.equal(calls, 2);
  assert.deepEqual(rows.map(row => row.tools), [1, 2, 1]);
});

test("offline setup reports a missing installed launcher and gives a scoped repair command", async t => {
  const home = tempDir("memro offline doctor ");
  for (const [name, value] of Object.entries({ MEMRO_HOME: home, CODEX_HOME: path.join(home, ".codex") })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const entry = path.join(home, ".memro", "hooks", "memro-mcp.mjs");
  const file = path.join(home, "config.toml");
  fs.writeFileSync(file, '[mcp_servers.memro]\ncommand = "node"\nargs = [\n' + JSON.stringify(entry) + ',\n"--tools=lite",\n]\n');
  assert.equal(readServer(file).profile, "lite");
  assert.deepEqual(readServer(file).stdio, { command: "node", args: [entry, "--tools=lite"] });
  const options = { cwd: home, inProject: false, check: () => assert.fail("offline diagnostics contacted a server") };
  const [broken] = await diagnose([client(file, "codex")], options);
  assert.match(broken.problem, /launcher missing.*connect --offline --client codex/);
  assert.equal(broken.tools, undefined);
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "throw Error('doctor must not run a configured executable')");
  const [repaired] = await diagnose([client(file, "codex")], options);
  assert.equal(repaired.tools, 2);
  assert.equal(repaired.problem, undefined);
});

test("doctor retains the exact stdio launcher for JSON arrays and command strings", () => {
  const home = tempDir("memro-stdio-");
  const entry = path.join(home, "hooks", "memro-mcp.mjs");
  const command = path.join(home, "Node Files", "node.exe");
  const args = [entry, "--tools=lite"];
  const file = path.join(home, "settings.json");
  for (const server of [{ command, args }, { command: [command, ...args] }]) {
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { memro: server } }));
    assert.deepEqual(readServer(file).stdio, { command, args });
    assert.equal(readServer(file).entry, entry);
  }
});

test("doctor ignores damaged timing records, negative durations and clocks in the future", () => {
  const done = { t: "2026-12-30T12:00:00Z", event: "Stop", outcome: "hook-done", ms: 12 };
  const rows = [null, {}, done, { ...done, ms: -1 }, { ...done, event: null },
    { ...done, event: "bad\nline" }, { ...done, t: "2026-12-31T12:00:00Z" }];
  assert.deepEqual(hookHealth(rows.map(e => JSON.stringify(e)), { now: Date.parse(done.t) }).rows,
    [{ event: "Stop", count: 1, p50: 12, p95: 12 }]);
});
