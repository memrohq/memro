// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Standalone release check. No checkout imports, profile, credentials or sign-in.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const win = process.platform === "win32";
const version = "0.1.24";
async function testPort() {
  for (;;) {
    const server = net.createServer();
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    if (port !== 47817) return port;
  }
}

const port = await testPort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro first use "));
const profile = path.join(home, ".memro");
const project = path.join(home, "store");
const pkg = path.join(home, "node_modules", "memro-cli");
const bin = path.join(pkg, "bin", "memro.js");
const hook = path.join(profile, "hooks", "memro-hook.mjs");
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
  PATHEXT: process.env.PATHEXT, TEMP: home, TMP: home, TMPDIR: home,
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, "roaming"), LOCALAPPDATA: path.join(home, "local"),
  MEMRO_HOME: home, MEMRO_LOCAL_PORT: String(port), CODEX_HOME: path.join(home, ".codex"),
  npm_config_cache: path.join(home, "cache"), npm_config_userconfig: path.join(home, ".npmrc"),
  NO_COLOR: "1", CI: "true", MEMRO_HOOK_WAIT_SECONDS: "1",
};
const run = (exe, args, options = {}) => execFileSync(exe, args, {
  cwd: project, env, encoding: "utf8", timeout: 90000, ...options,
});
const cli = (...args) => run(process.execPath, [bin, ...args]);
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const settings = () => read(path.join(profile, "local.json"));

function checkEdit(engine) {
  const file = path.join(project, engine + ".ts");
  fs.writeFileSync(file, "let price = 0;\n");
  const edit = session => run(process.execPath, [hook, "claude-code"], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: session,
      cwd: project, tool_name: "Edit", tool_input: { file_path: file, old_string: "0", new_string: "1" } }),
  });
  assert.doesNotMatch(edit("aaaa1111-0000"), /"deny"/);
  const response = JSON.parse(edit("bbbb2222-0000")).hookSpecificOutput;
  assert.equal(response.permissionDecision, "deny");
  assert.match(response.permissionDecisionReason, /aaaa1111/);
  console.log(engine + " PASS: installed hook allows one editor and names the holder to the other");
}

try {
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(home, "package.json"), '{"private":true}');
  // Only fixed, literal arguments go through cmd.exe on Windows.
  run(win ? "npm.cmd" : "npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund",
    "--no-package-lock", "memro-cli@" + version], { cwd: home, shell: win });
  assert.equal(read(path.join(pkg, "package.json")).version, version);
  assert.ok(fs.existsSync(path.join(home, "node_modules", ".bin", win ? "memro-cli.cmd" : "memro-cli")));
  console.log("PASS: installed published memro-cli@" + version);
  run("git", ["init", "-q"]);
  const output = cli("offline", "--client", "claude-code", "--yes");
  assert.match(output, /No Memro account required/);
  assert.doesNotMatch(output, /Local demo failed/);
  assert.match(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"), /memro-hook\.mjs/);
  assert.match(cli("remember", "Storefront uses blue checkout buttons."), /Remembered on this machine/);
  assert.equal(settings().port, port);
  assert.notEqual(settings().engine, "blood");
  assert.match(cli("recall", "Storefront"), /blue checkout buttons/);
  console.log("Node PASS: offline setup, hook registration, remember and recall");
  checkEdit("Node");
  cli("local", "on", "--fast");
  assert.equal(settings().port, port);
  assert.equal(settings().engine, "blood");
  assert.ok(fs.statSync(path.join(profile, "bin", win ? "memro-blood.exe" : "memro-blood")).size > 0);
  assert.ok(fs.statSync(path.join(profile, "local-memory.before-blood.sqlite")).size > 0);
  assert.match(cli("recall", "Storefront"), /blue checkout buttons/);
  console.log("Blood PASS: download, first-switch backup, startup and Node memory retained");
  checkEdit("Blood");
  cli("remember", "Invoices use green headers.");
  cli("local", "on");
  assert.match(cli("recall", "Invoices"), /green headers/);
  assert.equal(settings().port, port);
  assert.notEqual(settings().engine, "blood");
  console.log("Node PASS: switched back and recalled the Blood memory");
} finally {
  try {
    if (fs.existsSync(path.join(profile, "local.json")) && settings().port === port) {
      cli("local", "off");
      await wait(300);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  }
}
