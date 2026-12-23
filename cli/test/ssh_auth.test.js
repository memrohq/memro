// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workspaceSSHSession } from "../src/cli.js";

test("workspace SSH stores and reuses a normal session, never an API key", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-ssh-auth-"));
  const file = path.join(root, "ssh-session.json");
  const calls = [];
  const prompts = ["pilot@example.test", "123456"];
  const requestFn = async (_api, route, options = {}) => {
    calls.push({ route, options });
    if (route === "/auth/login") return { ok: true, status: 200, data: { success: true } };
    if (route === "/auth/verify") return { ok: true, status: 200, data: { token: "session-token" } };
    if (route === "/auth/whoami") return { ok: true, status: 200, data: { auth: "session" } };
    throw new Error(`unexpected route ${route}`);
  };
  const opts = { api: "https://api.example.test" };
  const token = await workspaceSSHSession(opts, { file, requestFn, prompt: async () => prompts.shift(), environment: {} });
  assert.equal(token, "session-token");
  assert.deepEqual(calls.map(({ route }) => route), ["/auth/login", "/auth/verify", "/auth/whoami"]);
  assert.equal(calls[0].options.json.email, "pilot@example.test");
  assert.equal(calls[1].options.json.code, "123456");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { api_url: opts.api, token });
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  let prompted = false;
  const reused = await workspaceSSHSession(opts, {
    file,
    requestFn: async (_api, route, options) => {
      assert.equal(route, "/auth/whoami");
      assert.equal(options.key, token);
      return { ok: true, status: 200, data: { auth: "session" } };
    },
    prompt: async () => { prompted = true; return ""; },
    environment: {},
  });
  assert.equal(reused, token);
  assert.equal(prompted, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("workspace SSH rejects an API key masquerading as a session token", async () => {
  await assert.rejects(workspaceSSHSession({ api: "https://api.example.test" }, {
    file: path.join(os.tmpdir(), "memro-no-session-file.json"),
    requestFn: async () => ({ ok: true, status: 200, data: { auth: "api_key" } }),
    environment: { MEMRO_SESSION_TOKEN: "api-key" },
  }), /MEMRO_SESSION_TOKEN is not a valid Memro session/);
});
