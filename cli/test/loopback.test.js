// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { loopback } from "../src/loopback.js";

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return "http://127.0.0.1:" + server.address().port;
}

test("offline hook sends UTF-8 JSON and preserves the coordinator's response", async t => {
  const body = JSON.stringify({ message: "Ça marche 🐙" });
  const reply = { code: "queue_full", accepted: false };
  let received;
  const url = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = [req.method, req.url, req.headers.authorization, req.headers["content-length"], Buffer.concat(chunks).toString()];
    res.writeHead(503);
    res.end(JSON.stringify(reply));
  });
  const route = "/coordination/intent?q=a%20b";
  const r = await loopback(url + route, { method: "POST", headers: { Authorization: "Bearer test" }, body });
  assert.deepEqual(received, ["POST", route, "Bearer test", String(Buffer.byteLength(body)), body]);
  assert.equal(r.ok, false);
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), reply);
});

test("offline hooks reject non-local targets and never follow redirects", async t => {
  for (const target of ["http://example.invalid:8800", "https://127.0.0.1:8800", "http://user@127.0.0.1:8800"]) {
    await assert.rejects(loopback(target), /Invalid local coordinator/);
  }
  const hits = [];
  const url = await listen(t, (req, res) => {
    hits.push(req.url);
    res.writeHead(307, { Location: "/other" });
    res.end();
  });
  await assert.rejects(loopback(url + "/health"), /Invalid local response/);
  assert.deepEqual(hits, ["/health"]);
});

test("truncated and interrupted responses never count as receipts", { timeout: 10000 }, async t => {
  const controller = new AbortController();
  const url = await listen(t, (req, res) => {
    res.writeHead(200, { "Content-Length": "100" });
    res.write('{"granted":true}', () => {
      if (req.url === "/cancel") controller.abort();
      else res.destroy();
    });
  });
  await assert.rejects(loopback(url + "/truncated"));
  await assert.rejects(loopback(url + "/cancel", { signal: controller.signal }));
});

test("a stale listener cannot stream an oversized response into the hook", async t => {
  const url = await listen(t, (req, res) => {
    if (req.url === "/declared") {
      res.writeHead(200, { "Content-Length": "9000000" });
      return res.flushHeaders();
    }
    const block = Buffer.alloc(1024 * 1024, 32);
    for (let i = 0; i < 8; i++) res.write(block);
    res.end("0");
  });
  for (const path of ["/declared", "/streamed"]) {
    await assert.rejects(loopback(url + path, { signal: AbortSignal.timeout(5000) }), /response too large/);
  }
});
