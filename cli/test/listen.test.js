// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "../src/cli.js";
import { createCoordinator } from "../src/local.js";
import { listen, loadAdapter } from "../src/listen.js";

test("only an explicit local adapter handles terminal messages", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro listener "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "adapter.mjs");
  fs.writeFileSync(file, "export function onMessage(message) { return message.text; }");
  assert.equal((await loadAdapter(parseArgs(["listen", "--adapter", file]).adapter))({text:"ok"}), "ok");
  await assert.rejects(loadAdapter("https://invalid.example/tool.mjs"), /trusted/);
  assert.throws(() => parseArgs(["listen", "--adapter", file, "--adapter", file]), /one trusted/);
  assert.throws(() => parseArgs(["listen", "--adapter", file, "extra"]), /Unexpected/);
});

test("a listener consumes only fresh addressed messages, serially, and releases its local lease", { timeout: 5000 }, async () => {
  const { routes } = createCoordinator();
  const stop = new AbortController();
  const states = [], received = [];
  let polls = 0, released = false;
  const request = async (route, body, session) => {
    if (body?.status?.state) states.push(body.status.state);
    const inbox = "inbox/" + session;
    if (!body && !polls++) {
      for (const [resource, intent, session_id] of [[inbox, "echo $(whoami)", "sender"], ["inbox/other","other","peer"],
        [inbox,"notice","memro-stuck"], [inbox,"second","user"]]) {
        routes["POST /coordination/intent"]({resource, intent, session_id});
      }
    }
    const [status, data] = routes[(body ? "POST " : "GET ") + route.split("?")[0]](body || {});
    if (!body) data.intents.push(data.intents[0], { ...data.intents[0], id: "expired", expires_at: new Date(0).toISOString() });
    if (data.released) {
      assert.equal(body.status, "completed");
      released = true;
    }
    if (polls >= 2) stop.abort();
    return {ok: status === 200, status, data};
  };
  await listen(request, async m => {
    assert.ok(Object.isFrozen(m));
    assert.equal(states.at(-1), "working");
    assert.equal(m.approved, undefined);
    received.push(m.text);
  }, { signal: stop.signal, pollMs: 1, log: () => {} });
  assert.deepEqual(received, ["echo $(whoami)", "second"]);
  assert.deepEqual(states, ["idle","working","idle","working","idle"]);
  assert.ok(released);
});

test("adapter failure exits and releases without retrying an uncertain delivery", async () => {
  const calls = [];
  const request = async (route, body, session) => {
    calls.push({ route, body });
    return {ok:true, data:{granted:true, lease_id:"test", intents:[
      {resource:"inbox/"+session, intent:"one", id:"a", expires_at:new Date(Date.now()+10000).toISOString()}]}};
  };
  await assert.rejects(listen(request, () => { throw Error("adapter stopped"); }, {log:()=>{}}), /adapter stopped/);
  assert.equal(calls.at(-1).route, "/coordination/release");
  assert.equal(calls.at(-1).body.status, "abandoned");
  assert.equal(calls.length, 4);
});
