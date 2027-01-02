// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "../src/child.js";
import { tempDir } from "../test-support/temp.js";

const hook = fileURLToPath(new URL("../../integrations/claude-code/hooks/session-start.mjs", import.meta.url));

async function session(t, { key = true, duplicate = false, drop = false } = {}) {
  const home = tempDir("memro-session-start-");
  if (duplicate) fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { memro: {} } }));
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: new URL(req.url, "http://localhost"), auth: req.headers.authorization });
    if (drop) return req.socket.destroy();
    res.end(JSON.stringify({ results: [
      { memory_type: "profile", content: "Keep the\nrelease notes short." },
      { content: "Use the shared coordinator." },
    ] }));
  });
  do {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    if (server.address().port !== 47817) break;
    await new Promise(resolve => server.close(resolve));
  } while (true);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const env = { ...process.env, HOME: home, USERPROFILE: home, MEMRO_HOME: home, CLAUDE_PROJECT_DIR: home,
    GIT_CEILING_DIRECTORIES: path.dirname(home), MEMRO_API_URL: "http://127.0.0.1:" + server.address().port };
  for (const k of ["CLAUDE_PLUGIN_OPTION_API_KEY", "MEMRO_API_KEY", "GIT_DIR", "GIT_WORK_TREE"]) delete env[k];
  if (key) env.MEMRO_API_KEY = "session-test";
  const stdout = await promisify(execFile)(process.execPath, [hook], { cwd: home, env, timeout: 15000 });
  const { hookSpecificOutput, systemMessage } = JSON.parse(stdout);
  assert.equal(hookSpecificOutput.hookEventName, "SessionStart");
  const context = hookSpecificOutput.additionalContext;
  assert.match(context, /^Memro is the long-term memory/);
  assert.equal(requests.length, key ? 1 : 0);
  if (key) {
    assert.equal(requests[0].url.pathname, "/search");
    assert.ok(requests[0].url.searchParams.get("query").startsWith(path.basename(home) + " project:"));
    assert.equal(requests[0].auth, "Bearer session-test");
  }
  return { context, systemMessage };
}

test("SessionStart without a key gives setup guidance without calling search", async t => {
  const { context, systemMessage } = await session(t, { key: false });
  assert.match(systemMessage, /no API key/);
  assert.doesNotMatch(context, /Memro recalled/);
});

test("SessionStart falls back to the note when the server drops the connection", async t => {
  const { context, systemMessage } = await session(t, { drop: true });
  assert.equal(systemMessage, undefined);
  assert.doesNotMatch(context, /Memro recalled/);
});

test("SessionStart renders recalled memories as separate single-line notes", async t => {
  const { context, systemMessage } = await session(t);
  assert.equal(systemMessage, undefined);
  assert.match(context, /\n- \[profile\] Keep the release notes short\.\n- \[memory\] Use the shared coordinator\.$/);
});

test("SessionStart warns about duplicate Claude tools without losing recall", async t => {
  const { context, systemMessage } = await session(t, { duplicate: true });
  assert.match(systemMessage, /tools show twice.*disconnect --client claude-code/);
  assert.match(context, /Memro recalled/);
});
