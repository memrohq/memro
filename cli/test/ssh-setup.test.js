// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../src/cli.js";
import { connectSSH, remoteSetupScript, sshClient, sshTarget } from "../src/ssh-setup.js";

test("connect --ssh parses an SSH target, agent and dry-run", () => {
  assert.deepEqual(parseArgs(["connect", "--ssh", "builder@buildbox", "--agent", "claude", "--dry-run"]), {
    command: "connect", clients: null, yes: false, api: "https://api.memro.co", apiExplicit: false, instructions: true,
    hooks: true, memory: true, scope: "user", key: null, envKey: false, args: [], from: null, base: null,
    here: false, listen: false, passthrough: [], scopeExplicit: false, sshHost: "builder@buildbox",
    sshAgent: "claude", sshDryRun: true,
  });
  assert.throws(() => parseArgs(["connect", "--ssh"]), /--ssh needs a host/);
  assert.equal(parseArgs(["connect", "--dry-run", "--ssh", "buildbox"]).sshDryRun, true);
  assert.throws(() => parseArgs(["connect", "--dry-run"]), /--dry-run needs/);
  assert.equal(parseArgs(["connect", "--ssh", "buildbox", "--api", "https://api.test"]).apiExplicit, true);
});

test("SSH targets reject options and shell syntax while supporting aliases and IPv6", () => {
  assert.equal(sshTarget("builder@buildbox"), "builder@buildbox");
  assert.equal(sshTarget("[2001:db8::1]"), "[2001:db8::1]");
  assert.equal(sshClient("claude"), "claude-code");
  assert.throws(() => sshTarget("-oProxyCommand=bad"), /--ssh needs a host/);
  assert.throws(() => sshTarget("builder@host;touch /tmp/pwned"), /--ssh needs a host/);
  assert.throws(() => sshClient("arbitrary"), /Unknown agent/);
});

test("connect over SSH approves a device code and sends it only through ssh stdin", async () => {
  const calls = [];
  const remote = [];
  const output = [];
  const requestFn = async (api, route, options) => {
    calls.push({ api, route, options });
    if (route === "/auth/device/code") return { ok: true, status: 200, data: { device_code: "device-secret", user_code: "ABCD-EFGH" } };
    return { ok: true, status: 200, data: { approved: true } };
  };
  const result = await connectSSH({ sshHost: "builder@buildbox", sshAgent: "claude" }, {
    api: "https://api.test", token: "person-session-secret", requestFn,
    spawnSyncFn: (...args) => { remote.push(args); return { status: 0 }; },
    out: (line) => output.push(line),
  });
  assert.equal(result, undefined);
  assert.deepEqual(calls.map((call) => call.route), ["/auth/device/code", "/auth/device/approve"]);
  assert.equal(calls[1].options.key, "person-session-secret");
  assert.deepEqual(calls[1].options.json, { user_code: "ABCD-EFGH" });
  assert.equal(remote[0][0], "ssh");
  assert.deepEqual(remote[0][1], ["builder@buildbox", "node --version && node -"]);
  assert.match(remote[0][2].input, /device-secret/);
  assert.doesNotMatch(remote[0][1].join(" "), /device-secret|ABCD-EFGH|person-session-secret/);
  assert.match(remote[0][2].input, /credentials\.json/);
  // The saved api_url is exactly the --api the remote connect gets, so it reuses the key.
  assert.match(remote[0][2].input, /"api":"https:\/\/api\.test"/);
  assert.match(remote[0][2].input, /api_url:p\.api,/);
  assert.doesNotMatch(remote[0][2].input, /child_process|npx/);
  assert.deepEqual(remote[1][1], ["builder@buildbox", "npx --yes memro-cli connect --yes --api https://api.test --client claude-code"]);
  assert.doesNotMatch(remote[1][1].join(" "), /device-secret|ABCD-EFGH|person-session-secret/);
  assert.deepEqual(output, ["Memro is connected on builder@buildbox."]);
});

test("dry-run prints setup steps without authenticating or starting SSH", async () => {
  const output = [];
  let requests = 0;
  let ssh = 0;
  await connectSSH({ sshHost: "buildbox", sshAgent: "codex", sshDryRun: true }, {
    api: "https://api.test", token: "", requestFn: async () => { requests++; },
    spawnSyncFn: () => { ssh++; }, out: (line) => output.push(line),
  });
  assert.equal(requests, 0);
  assert.equal(ssh, 0);
  assert.match(output[0], /Node\.js/);
  assert.match(output[0], /approve a short-lived device connection/);
  assert.match(output[0], /--client codex/);
});

test("non-dry-run requires a signed-in person session before creating a device flow", async () => {
  let requests = 0;
  await assert.rejects(connectSSH({ sshHost: "buildbox" }, {
    api: "https://api.test", token: "", requestFn: async () => { requests++; },
  }), /Run `npx memro-cli login` on this machine first/);
  assert.equal(requests, 0);
});

test("remote bootstrap keeps the device code in stdin and writes credentials privately", () => {
  const script = remoteSetupScript({ api: "https://api.test", deviceCode: "private-device-code", client: "codex" });
  assert.match(script, /private-device-code/);
  assert.match(script, /Node\.js 18 or newer is required/);
  assert.match(script, /chmodSync\(file,0o600\)/);
  assert.doesNotMatch(script, /child_process|npx/);
  assert.doesNotThrow(() => new Function(script));
});
