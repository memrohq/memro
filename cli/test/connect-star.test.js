// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("connect shows one GitHub star invitation after success and none when it stops", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-connect-star-"));
  const previous = process.env;
  process.env = { ...previous, HOME: home, USERPROFILE: home, MEMRO_HOME: home,
    CODEX_HOME: path.join(home, ".codex"), NO_COLOR: "1", CI: "true" };
  delete process.env.MEMRO_API_KEY;
  delete process.env.MEMRO_HOOKS_DIR;
  t.after(() => {
    process.env = previous;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const { main } = await import("../src/cli.js");
  t.mock.method(globalThis, "fetch", async () => Response.json({ agent_id: "test" }));
  let output = "";
  t.mock.method(process.stdout, "write", chunk => { output += chunk; return true; });
  const star = "★ If Memro helps, star it on GitHub: github.com/memrohq/memro";
  const connect = async (...args) => {
    output = "";
    await main(["connect", "--client", "codex", "--no-instructions", ...args]);
    return output.split("\n").map(line => line.trim()).filter(line => line.includes("★"));
  };
  assert.deepEqual(await connect("--key", "memro_sk_test", "--no-hooks"), [star]);
  fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
  fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ api_key: "memro_sk_test" }));
  assert.deepEqual(await connect("--offline"), []);
  fs.unlinkSync(path.join(home, ".memro", "credentials.json"));
  assert.deepEqual(await connect("--offline"), [star]);
});
