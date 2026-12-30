// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { importOffline } from "../src/cli.js";

const creds = { api_url: "https://api.test", api_key: "memro_sk_test" };

test("upgrading an offline machine moves its memories once, keeping project and date", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-upgrade-"));
  const file = path.join(dir, "local-memory.json");
  const memories = Array.from({ length: 501 }, (_, i) => ({ id: `m${i}`, content: `fact ${i}`, memory_type: "semantic",
    project_id: i === 0 ? "" : "shop", created_at: "2026-12-25T10:00:00.000Z" }));
  fs.writeFileSync(file, JSON.stringify(memories));
  const calls = [];
  const killed = [];
  const lines = [];
  const moved = await importOffline(creds, {
    file, local: { pid: 4242 }, out: (l) => lines.push(l), kill: (pid, sig) => killed.push([pid, sig]),
    requestFn: async (api, route, opts) => { calls.push({ api, route, opts }); return { ok: true, status: 201, data: {} }; },
  });
  assert.equal(moved, 501);
  assert.deepEqual(calls.map((c) => [c.api, c.route, c.opts.key, c.opts.json.memories.length]),
    [["https://api.test", "/memories/batch", "memro_sk_test", 500], ["https://api.test", "/memories/batch", "memro_sk_test", 1]]);
  assert.deepEqual(calls[0].opts.json.memories[0], { content: "fact 0", memory_type: "semantic", scope: "global",
    document_date: "2026-12-25T10:00:00.000Z", metadata: { source: "offline" } });
  assert.equal(calls[0].opts.json.memories[1].project_id, "shop");
  assert.equal(fs.existsSync(file), false, "the local file is set aside so nothing is sent twice");
  assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith("local-memory.imported-")).length, 1);
  assert.deepEqual(killed, [[4242, "SIGTERM"]], "the coordinator restarts to sync with the account");
  assert.match(lines[0], /Moved 501 offline memories/);
});

test("a failed upload keeps the local file for another try", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-upgrade-"));
  const file = path.join(dir, "local-memory.json");
  fs.writeFileSync(file, JSON.stringify([{ content: "deploys on Tuesdays" }]));
  await assert.rejects(importOffline(creds, { file, local: {}, out: () => {}, requestFn: async () => ({ ok: false, status: 500, data: { message: "down" } }) }),
    /Couldn't move offline memories.*0 of 1.*down/);
  assert.equal(fs.existsSync(file), true);
});

test("with nothing remembered offline it only reports the switch", async () => {
  const lines = [];
  let called = false;
  const moved = await importOffline(creds, { file: path.join(os.tmpdir(), "memro-none-" + Date.now() + ".json"), local: {}, out: (l) => lines.push(l),
    requestFn: async () => { called = true; return { ok: true }; } });
  assert.equal(moved, 0);
  assert.equal(called, false);
  assert.match(lines[0], /now syncs to your account/);
});

test("offline retries send the same per-memory ID after a lost response (#482)", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "memro-receipt-")), "local-memory.json");
  const id = "c321c1db-1b30-484a-9154-a6bb73055d12";
  fs.writeFileSync(file, JSON.stringify([{ id, content: "Keep this" }]));
  const ids = [];
  const requestFn = async (_, __, { json }) => {
    ids.push(json.memories[0].metadata.offline_id);
    if (ids.length === 1) throw Error("lost reply");
    return { ok: true };
  };
  const send = () => importOffline(creds, { file, local: {}, requestFn, out: () => {} });
  await assert.rejects(send(), /lost reply/);
  await send();
  assert.deepEqual(ids, [id, id]);
});
