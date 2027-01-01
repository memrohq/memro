// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Windows transport experiment. Only the supervised benchmark can access the
// worker. It is never registered in a tool's config or in a user's profile.
import assert from "node:assert/strict";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "../../../src/child.js";
import { startCoordinator } from "../soak.mjs";

const limit = 1024 * 1024;
const events = {
  UserPromptSubmit: { prompt: "Where is the cart rounding rule?" },
  PreToolUse: { tool_name: "Bash", tool_input: { command: "npm test" } },
  PostToolUse: { tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: "ok" },
};

function invoke(file, args, env, cwd, body, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { env, cwd, timeout, killSignal: "SIGKILL" },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on("error", reject);
    child.stdin.end(body ? JSON.stringify(body) + "\n" : "");
  });
}

async function openWorker(cwd) {
  const { run, prepareLocalHook, loadConfig, flushReports } = await import("../../../src/hook.js");
  const id = randomBytes(32).toString("hex"), key = randomBytes(32);
  let busy = false;
  const server = net.createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(9000, () => socket.destroy());
    let bytes = Buffer.alloc(0);
    socket.on("data", async chunk => {
      if (bytes.length + chunk.length > 40 + limit) return socket.destroy();
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 40) return;
      if (!timingSafeEqual(bytes.subarray(0, 32), key)) return socket.destroy();
      const size = bytes.readUInt32LE(36);
      if (size > limit || busy) return socket.destroy();
      if (bytes.length < 40 + size) return;
      socket.pause();
      busy = true;
      try {
        assert.equal(bytes.length, 40 + size);
        const raw = JSON.parse(bytes.subarray(40).toString("utf8"));
        assert.ok(raw.cwd === cwd && raw.session_id === "22222222" && Object.hasOwn(events, raw.hook_event_name));
        const cfg = loadConfig();
        assert.ok(cfg?.localOnly);
        prepareLocalHook(bytes.readUInt32LE(32));
        const reply = await run(raw, cfg, "codex");
        await flushReports();
        const msg = Buffer.from(reply ? JSON.stringify(reply) + "\n" : "");
        const header = Buffer.alloc(4);
        header.writeUInt32LE(msg.length);
        socket.end(Buffer.concat([header, msg]));
      } catch { socket.destroy(); }
      finally { busy = false; }
    });
  });
  server.listen("\\\\.\\pipe\\memro-bench-" + id);
  await once(server, "listening");
  return { server, env: { ...process.env, MEMRO_PROBE_PID: String(process.pid),
    MEMRO_PROBE_PIPE: id, MEMRO_PROBE_KEY: key.toString("hex") } };
}

function stats(values) {
  values.sort((a, b) => a - b);
  const at = p => +values[Math.ceil(values.length * p) - 1].toFixed(2);
  return { n: values.length, p50Ms: at(.5), p95Ms: at(.95) };
}

async function measure(home, client, samples) {
  const cwd = process.cwd();
  assert.equal(cwd, path.join(home, "shop"));
  assert.equal(process.env.MEMRO_HOME, home);
  const hook = path.join(home, ".memro", "hooks", "memro-hook.mjs");
  const cli = fileURLToPath(new URL("../../../bin/memro.js", import.meta.url));
  await invoke(process.execPath, [cli, "connect", "--offline", "--client", "codex"], process.env, cwd);
  let worker, live;
  try {
    live = await startCoordinator(home);
    worker = await openWorker(cwd);
    const direct = data => invoke(process.execPath, [hook, "codex"], process.env, cwd, data);
    const warm = data => invoke(client, [], worker.env, cwd, data);
    const base = { cwd, session_id: "22222222" };
    const patch = { ...base, hook_event_name: "PreToolUse", tool_name: "apply_patch",
      tool_input: { command: "*** Begin Patch\n*** Update File: cart.js\n@@\n-old\n+new\n*** End Patch" } };
    fs.writeFileSync(path.join(cwd, "cart.js"), "old\n");
    const resource = path.join(cwd, "cart.js").replaceAll("\\", "/");
    const claim = { resource, session_id: "codex:11111111", ttl_seconds: 300 };
    const held = await live.call("/coordination/claim", claim);
    assert.ok(held.granted);
    const decision = text => text.trim() && JSON.parse(text).hookSpecificOutput?.permissionDecision;
    for (const probe of [direct, warm]) assert.equal(decision(await probe(patch)), "deny");
    assert.ok((await live.call("/coordination/release", { ...claim, lease_id: held.lease_id })).released);
    assert.notEqual(decision(await warm(patch)), "deny");
    const active = await live.call("/coordination/active");
    assert.ok(active.claims.some(c => c.resource === resource && c.session_id === "codex:22222222"));
    const result = {};
    for (const [name, data] of Object.entries(events)) {
      const input = { ...base, ...data, hook_event_name: name };
      const ms = { direct: [], warm: [] };
      for (let i = -1; i < samples; i++) {
        const order = Object.entries({ direct, warm });
        if (i % 2) order.reverse();
        for (const [mode, probe] of order) {
          const start = performance.now();
          const text = await probe(input);
          if (i >= 0) ms[mode].push(performance.now() - start);
          assert.notEqual(decision(text), "deny");
        }
      }
      result[name] = { direct: stats(ms.direct), warm: stats(ms.warm) };
    }
    const lines = fs.readFileSync(path.join(path.dirname(hook), "log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    for (const event of Object.keys(events)) {
      const completed = lines.filter(l => l.event === event && l.outcome === "hook-done");
      assert.equal(completed.length, 2 * (samples + 1) + (event === "PreToolUse" ? 3 : 0));
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    worker?.server.close();
    await live?.crash();
  }
}

if (process.platform !== "win32") throw Error("Windows required.");
const client = path.resolve(process.argv[2]);
const samples = Number(process.argv[3] || 20);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 200);
if (process.argv[4] === "--isolated" && process.send) {
  await measure(process.env.MEMRO_HOME, client, samples);
} else {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memro-worker-test-")));
  const cwd = path.join(home, "shop");
  try {
    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    const { spawn } = await import("../../../src/child.js");
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), client, String(samples), "--isolated"], {
      cwd, stdio: ["ignore", "inherit", "inherit", "ipc"],
      env: { HOME: home, USERPROFILE: home, MEMRO_HOME: home, CODEX_HOME: path.join(home, ".codex"),
        APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, TEMP: home, TMP: home, TMPDIR: home,
        MEMRO_KEYCHAIN: "off", MEMRO_DISABLE_AUTO_UPDATE: "1", MEMRO_DISABLE_CONFLICT_SCAN: "1",
        MEMRO_LOCAL_PORT: "0", MEMRO_HOOK_WAIT_SECONDS: "0", PATH: home, SystemRoot: process.env.SystemRoot },
    });
    const [code] = await once(child, "close");
    if (code !== 0) throw Error("Isolated hook comparison failed.");
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 }); }
}
