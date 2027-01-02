// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "../src/child.js";
import { readServer } from "../src/doctor.js";
import { tempDir } from "../test-support/temp.js";

const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url))).version;

function fixture() {
  const home = tempDir("memro quickstart with spaces ");
  const root = path.join(home, ".memro");
  const credentials = path.join(root, "credentials.json");
  const codex = path.join(home, ".codex", "config.toml");
  const claude = path.join(home, ".claude.json");
  const env = { HOME: home, USERPROFILE: home, MEMRO_HOME: home, CODEX_HOME: path.dirname(codex),
    TEMP: home, TMP: home, TMPDIR: home, SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath),
    MEMRO_NO_CLAUDE_CLI: "1", MEMRO_LOCAL_PORT: "0", MEMRO_KEYCHAIN: "off", MEMRO_CONTEXT: "0" };
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, "quickstart", ...args], {
      env, cwd: home, encoding: "utf8", timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.deepEqual(fs.readdirSync(home).filter(n => n.startsWith("memro-quickstart-")), []);
    return result;
  }
  return { home, root, credentials, codex, claude, env, run };
}

function verified({ status, stdout, stderr }) {
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Saved +Run the test suite with pnpm test\.[\s\S]*New session[\s\S]*Asked +How do I run the test suite\?[\s\S]*Recalled +Run the test suite with pnpm test\./);
  assert.match(stdout, /Memory verified.*Sample removed/);
  assert.doesNotMatch(stdout, /https?:|memro_sk_|Create an account/);
}

test("one detected client gets real local memory and the sample stays out of its profile", () => {
  const { root, credentials, codex, claude, run } = fixture();
  fs.mkdirSync(path.dirname(codex));
  const result = run();
  verified(result);
  assert.match(result.stdout, /Codex.*local memory/i);
  assert.match(result.stdout, /\/hooks/);
  assert.equal(readServer(codex).profile, "lite");
  assert.equal(fs.existsSync(claude), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(credentials)), { mode: "local" });
  assert.deepEqual(fs.readdirSync(root).sort(), ["credentials.json", "hooks", "local.json"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "local.json"))).pid, undefined);
});

test("explicit Claude Code setup and a repeat keep the user's notes, chosen profile and unrelated servers", () => {
  const { root, claude, codex, run } = fixture();
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { other: { command: "other" } } }));
  const result = run("claude");
  verified(result);
  assert.match(result.stdout, /Claude Code/);
  assert.doesNotMatch(result.stdout, /\/hooks once/);
  assert.equal(fs.existsSync(codex), false);
  const config = JSON.parse(fs.readFileSync(claude));
  assert.equal(config.mcpServers.other.command, "other");
  const entry = config.mcpServers.memro;
  assert.equal(entry.args.at(-1), "--tools=lite");
  entry.args.pop();
  fs.writeFileSync(claude, JSON.stringify(config));
  const notes = path.join(root, "local-memory.json");
  fs.writeFileSync(notes, '[{"id":"original","content":"my own memory"}]');
  const repeat = run("claude-code");
  verified(repeat);
  assert.match(repeat.stdout, /already configured/);
  assert.equal(fs.readFileSync(claude, "utf8"), JSON.stringify(config));
  assert.equal(fs.existsSync(notes), false);
  assert.equal(fs.readFileSync(notes + ".migrated", "utf8"), '[{"id":"original","content":"my own memory"}]');
});

test("connecting a second tool preserves an installed same-release patch", () => {
  const { root, run } = fixture();
  verified(run("codex"));
  const file = path.join(root, "hooks", "hook-version.json");
  const custom = JSON.stringify({ hook: version + "+123456789abc" });
  fs.writeFileSync(file, custom);
  verified(run("claude"));
  assert.equal(fs.readFileSync(file, "utf8"), custom);
});

test("an ambiguous selection or unsupported tool makes no changes", () => {
  const { home, codex, claude, run } = fixture();
  fs.mkdirSync(path.dirname(codex));
  fs.writeFileSync(claude, "{}");
  for (const args of [[], ["cursor"], ["codex", "claude"]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /quickstart codex.*quickstart claude/);
  }
  assert.equal(run("--help").status, 0);
  assert.deepEqual(fs.readdirSync(home).sort(), [".claude.json", ".codex"]);
});

test("keep accounts, keychain references, unreadable credentials and existing remote clients untouched", () => {
  const { home, credentials, root, claude, codex, run } = fixture();
  fs.mkdirSync(root);
  for (const text of ['{"api_key":"private"}', '{"api_key_store":"keychain"}', '{"local_stack":"stack"}', "{"]) {
    fs.writeFileSync(credentials, text);
    const result = run("codex");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unchanged/);
    assert.doesNotMatch(result.stderr, /private/);
    assert.equal(fs.readFileSync(credentials, "utf8"), text);
    assert.equal(fs.existsSync(codex), false);
  }
  fs.rmSync(credentials);
  const remote = '{"mcpServers":{"memro":{"url":"https://example.invalid"}}}';
  fs.writeFileSync(claude, remote);
  assert.equal(run("claude").status, 1);
  assert.equal(fs.readFileSync(claude, "utf8"), remote);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(fs.readdirSync(home).sort(), [".claude.json", ".memro"]);
});

test("a broken installed MCP cannot report a successful recall or leak diagnostics", () => {
  const { root, run } = fixture();
  verified(run("codex"));
  fs.writeFileSync(path.join(root, "hooks", "memro-mcp.mjs"), 'throw Error("private diagnostic");');
  const result = run("codex");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not verify.*(?:memro|npx memro-cli) doctor/);
  assert.doesNotMatch(result.stderr + result.stdout, /private diagnostic|Memory verified|Recalled/);
});
