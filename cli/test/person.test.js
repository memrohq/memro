// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-person-"));
process.env.MEMRO_HOME = home;
delete process.env.MEMRO_HUMAN_SESSION_TOKEN;
const { answer, login, personToken } = await import("../src/person.js");
const API = "https://api.memro.test";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test("login signs in with an emailed code and saves a private session", async () => {
  const calls = [];
  await login({}, {
    api: API,
    ask: async (q) => (q.startsWith("Email") ? "you@memro.test" : "123456"),
    fetchImpl: async (url, init) => { calls.push([url, JSON.parse(init.body)]); return url.endsWith("/auth/verify") ? json({ token: "person-token" }) : json({}); },
    out: () => {},
  });
  assert.deepEqual(calls, [[`${API}/auth/login`, { email: "you@memro.test" }], [`${API}/auth/verify`, { email: "you@memro.test", code: "123456" }]]);
  const file = path.join(home, ".memro", "session.json");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600); // Windows has no POSIX modes
  assert.equal(personToken(API, {}), "person-token");
  assert.equal(personToken("https://other.test", {}), "", "a session is only used for its own server");
  fs.rmSync(file);
});

test("the desktop app's session for the same server is reused", () => {
  fs.rmSync(path.join(home, ".memro", "session.json"), { force: true }); // independent of the login test
  fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(home, ".memro", "desktop-workspace-session.json"), JSON.stringify({ api: API + "/", token: "desktop-token" }));
  assert.equal(personToken(API, {}), "desktop-token");
  assert.equal(personToken(API, { MEMRO_HUMAN_SESSION_TOKEN: "env-token" }), "env-token");
});

test("approve sends exactly yes and deny sends no or No: <reason>, as the person", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ auth: init.headers.Authorization, body: JSON.parse(init.body) }); return json({}); };
  const opts = { api: API, fetchImpl, out: () => {}, env: {} };
  await answer("yes", { args: ["codex:win1"] }, opts);
  await answer("no", { args: ["codex:win1"] }, opts);
  await answer("no", { args: ["codex:win1", "use", "the", "staging", "db"] }, opts);
  assert.deepEqual(sent.map((s) => [s.auth, s.body.resource, s.body.intent]), [
    ["Bearer desktop-token", "inbox/codex:win1", "yes"],
    ["Bearer desktop-token", "inbox/codex:win1", "no"],
    ["Bearer desktop-token", "inbox/codex:win1", "No: use the staging db"],
  ]);
  await assert.rejects(answer("yes", { args: ["codex:win1", "but", "carefully"] }, opts), /approve takes no text/);
  await assert.rejects(answer("yes", { args: [] }, opts), /Usage: npx memro-cli approve/);
  fs.rmSync(path.join(home, ".memro", "desktop-workspace-session.json"));
  await assert.rejects(answer("yes", { args: ["codex:win1"] }, opts), /npx memro-cli login/);
});
