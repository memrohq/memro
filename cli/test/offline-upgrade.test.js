// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { pendingTransfer } from "../src/light-store.js";
import { tempDir } from "../test-support/temp.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { importOffline } from "../src/cli.js";

const creds = { api_url: "https://api.test", api_key: "memro_sk_test" };

test("upgrading an offline machine moves its memories once, keeping project and date", async () => {
  const dir = tempDir("memro-upgrade-");
  const file = path.join(dir, "local-memory.json");
  const memories = Array.from({ length: 501 }, (_, i) => ({ id: `m${i}`, content: `fact ${i}`, memory_type: "semantic",
    project_id: i === 0 ? "" : "shop", created_at: "2026-12-25T10:00:00.000Z" }));
  memories[1].importance = 3;
  fs.writeFileSync(file, JSON.stringify(memories));
  const calls = [];
  const killed = [];
  const lines = [];
  const moved = await importOffline(creds, {
    file, local: { pid: 4242 }, out: (l) => lines.push(l), kill: (pid, sig) => sig === 0 ? false : killed.push([pid, sig]),
    requestFn: async (api, route, opts) => { calls.push({ api, route, opts }); return { ok: true, status: 201, data: {} }; },
  });
  assert.equal(moved, 501);
  assert.deepEqual(calls.map((c) => [c.api, c.route, c.opts.key, c.opts.json.memories.length]),
    [["https://api.test", "/memories/batch", "memro_sk_test", 500], ["https://api.test", "/memories/batch", "memro_sk_test", 1]]);
  assert.deepEqual(calls[0].opts.json.memories[0], { content: "fact 0", memory_type: "semantic", importance: 2, scope: "global",
    document_date: "2026-12-25T10:00:00.000Z", metadata: { source: "offline" } });
  assert.equal(calls[0].opts.json.memories[1].project_id, "shop");
  assert.equal(calls[0].opts.json.memories[1].importance, 3);
  assert.equal(fs.existsSync(file), false, "the local file is set aside so nothing is sent twice");
  assert.deepEqual(JSON.parse(fs.readFileSync(file + ".migrated", "utf8")), memories);
  assert.deepEqual(killed, [[4242, "SIGTERM"]], "the coordinator restarts to sync with the account");
  assert.match(lines[0], /Moved 501 offline memories/);
});

test("a retry after a failed batch sends only what is left, and everything is backed up", async () => {
  const dir = tempDir("memro-upgrade-");
  const file = path.join(dir, "local-memory.json");
  fs.writeFileSync(file, JSON.stringify(Array.from({ length: 1200 }, (_, i) => ({ id: `m${i}`, content: `fact ${i}` }))));
  const accepted = [];
  let request = 0;
  const requestFn = async (api, route, { json }) => {
    if (++request === 2) return { ok: false, status: 503, data: {} };
    accepted.push(...json.memories.map((m) => m.content));
    return { ok: true, status: 201, data: {} };
  };
  await assert.rejects(importOffline(creds, { file, local: {}, out: () => {}, requestFn }), /500 of 1200 moved/);
  const pending = pendingTransfer(file);
  try { assert.equal(pending.memories.length, 700); } finally { pending.close(); }
  assert.equal(await importOffline(creds, { file, local: {}, out: () => {}, requestFn }), 700);
  assert.equal(accepted.length, 1200);
  assert.equal(new Set(accepted).size, 1200, "nothing was sent twice");
  assert.equal(fs.existsSync(file), false);
  const backed = JSON.parse(fs.readFileSync(file + ".migrated", "utf8"));
  assert.equal(new Set(backed.map((m) => m.id)).size, 1200);
});

test("the legacy JSON writer stops before the snapshot and cannot restore accepted rows", async () => {
  const file = path.join(tempDir("memro-stop-"), "local-memory.json");
  const first = { content: "first" };
  fs.writeFileSync(file, JSON.stringify([first]));
  const accepted = [];
  const moved = await importOffline(creds, {
    file, local: { pid: 12345 }, out() {},
    kill(_, signal) {
      if (signal === 0) throw Object.assign(new Error("stopped"), { code: "ESRCH" });
      fs.writeFileSync(file, JSON.stringify([first, { content: "final save" }]));
    },
    requestFn: async (_, __, { json }) => { accepted.push(...json.memories.map(m => m.content)); return { ok: true }; },
  });
  assert.equal(moved, 2);
  assert.deepEqual(accepted, ["first", "final save"]);
  assert.equal(fs.existsSync(file), false);
});

test("a failed upload keeps the local file for another try", async () => {
  const dir = tempDir("memro-upgrade-");
  const file = path.join(dir, "local-memory.json");
  fs.writeFileSync(file, JSON.stringify([{ content: "deploys on Tuesdays" }]));
  await assert.rejects(importOffline(creds, { file, local: {}, out: () => {}, requestFn: async () => ({ ok: false, status: 500, data: { message: "down" } }) }),
    /Couldn't move offline memories.*0 of 1.*down/);
  assert.equal(fs.existsSync(file + ".migrated"), true);
  const pending = pendingTransfer(file);
  try { assert.equal(pending.memories[0].content, "deploys on Tuesdays"); } finally { pending.close(); }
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
  const file = path.join(tempDir("memro-receipt-"), "local-memory.json");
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
