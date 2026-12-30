#!/usr/bin/env node
// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Compare the full UserPromptSubmit hook with the cloud conflict scan disabled
// and enabled. Git worktrees and a local deterministic API server are used;
// conflict detection in the enabled arm runs in its detached worker.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "memro-prompt-latency-"));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const samples = Math.max(30, Number(option("--samples", 30)) || 30);
const warmups = Math.max(3, Number(option("--warmups", 3)) || 3);
const outFile = option("--out", "");
const stateDir = path.resolve(option("--state-dir", path.join(TEMP, "memro-home")));
const independent = args.includes("--independent");
const disableRulesCache = args.includes("--disable-rules-cache");

const git = (cwd, ...gitArgs) => execFileSync("git", ["-c", "user.name=Latency benchmark", "-c", "user.email=latency@example.test", ...gitArgs], {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
}).trim();
const percentile = (values, fraction) => {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(ordered.length * fraction) - 1)];
};
const round = (n) => Math.round(n * 100) / 100;

function fixture(peerCount, disjoint = false) {
  const repo = path.join(TEMP, `repo-${peerCount}`);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "https://example.test/bench/prompt-latency.git");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "task.js"), 'export const shared = "base";\n');
  for (let i = 0; i < peerCount; i++) fs.writeFileSync(path.join(repo, "src", `peer-${i}.js`), 'export const shared = "base";\n');
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");

  const current = path.join(TEMP, `current-${peerCount}`);
  git(repo, "worktree", "add", "-q", "-b", `current/${peerCount}`, current);
  fs.writeFileSync(path.join(current, "src", "task.js"), 'export const shared = "current";\n');
  git(current, "add", "-A");
  git(current, "commit", "-qm", "current agent change");

  const peers = [];
  for (let i = 0; i < peerCount; i++) {
    const dir = path.join(TEMP, `peer-${peerCount}-${i}`);
    git(repo, "worktree", "add", "-q", "-b", `peer/${peerCount}/${i}`, dir);
    const changedPath = disjoint ? `src/peer-${i}.js` : "src/task.js";
    fs.writeFileSync(path.join(dir, changedPath), `export const shared = "peer-${i}";\n`);
    peers.push({ dir, branch: `peer/${peerCount}/${i}`, session_id: `peer-${peerCount}-${i}`, changedPath });
  }
  return { repo, current, currentBranch: `current/${peerCount}`, peers, changedPath: "src/task.js" };
}

const workspaceStatus = (agent, branch) => ({
  v: 1,
  state: "working",
  branch,
  repo: "prompt-latency",
  repo_id: "prompt-latency-repo",
  checkout: `${agent.dir.replaceAll("\\", "/")}@${os.hostname()}`,
  changed_files: [{ path: `prompt-latency/${agent.changedPath || "src/task.js"}`, lines: ["1-1"] }],
});

let claims = [];
let intents = [];
let routeStats = {};
const apiServer = createServer(async (request, response) => {
  response.setHeader("Connection", "close");
  routeStats[request.url] = (routeStats[request.url] || 0) + 1;
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  if (new URL(request.url, "http://benchmark.local").pathname === "/coordination/active") {
    response.end(JSON.stringify({ claims, intents }));
    return;
  }
  const pathname = new URL(request.url, "http://benchmark.local").pathname;
  if (pathname === "/rules") {
    response.end("[]");
    return;
  }
  if (pathname === "/search") {
    response.end(JSON.stringify({ results: [] }));
    return;
  }
  if (request.url === "/coordination/conflict-notice") {
    for (const recipient of [body.session_id, body.other_session]) {
      const sender = recipient === body.session_id ? body.other_session : body.session_id;
      intents.push({ id: `notice-${recipient}`, resource: `inbox/${recipient}`, session_id: sender, intent: body.message });
    }
  } else if (request.url === "/coordination/intent" && String(body.resource || "").startsWith("inbox/")) {
    intents.push({ id: `intent-${intents.length}`, resource: body.resource, session_id: body.session_id, intent: body.intent });
  }
  response.end(JSON.stringify({ notified: true, id: `message-${intents.length}` }));
});
apiServer.keepAliveTimeout = 60_000;
apiServer.headersTimeout = 65_000;
await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
const api = `http://127.0.0.1:${apiServer.address().port}`;

const { handle, sessionOf } = await import("../../cli/src/hook.js");
const cfg = { api, apiKey: "test-key" };
const resultRows = [];
const savedHome = process.env.MEMRO_HOME;
const savedDisable = process.env.MEMRO_DISABLE_CONFLICT_SCAN;
const savedApi = process.env.MEMRO_API_URL;
const savedKey = process.env.MEMRO_API_KEY;
const savedRulesCache = process.env.MEMRO_DISABLE_RULES_CACHE;
process.env.MEMRO_API_URL = api;
process.env.MEMRO_API_KEY = "test-key";
if (disableRulesCache) process.env.MEMRO_DISABLE_RULES_CACHE = "1";
else delete process.env.MEMRO_DISABLE_RULES_CACHE;

async function waitForWorker(lockFile, timeoutMs = 30_000) {
  const stopAt = Date.now() + timeoutMs;
  while (fs.existsSync(lockFile) && Date.now() < stopAt) await new Promise((resolve) => setTimeout(resolve, 25));
  if (fs.existsSync(lockFile)) throw new Error(`detached conflict scan did not finish within ${timeoutMs}ms: ${lockFile}`);
}

try {
  for (const peerCount of [0, 2, 5]) {
    const f = fixture(peerCount, independent);
    const own = { dir: f.current };
    const allClaims = [
      { resource: "agents/prompt-latency", session_id: "prompt-latency", repo_id: "prompt-latency-repo", status: workspaceStatus(own, f.currentBranch) },
      ...f.peers.map((peer) => ({ resource: `agents/${peer.session_id}`, session_id: peer.session_id,
        repo_id: "prompt-latency-repo", status: workspaceStatus(peer, peer.branch) })),
    ];
    for (const arm of ["without-conflict-scan", "with-detached-conflict-scan"]) {
      claims = allClaims;
      intents = [];
      routeStats = {};
      const armState = path.join(stateDir, `${arm}-${peerCount}`);
      process.env.MEMRO_HOME = armState;
      if (arm === "without-conflict-scan") process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
      else delete process.env.MEMRO_DISABLE_CONFLICT_SCAN;
      fs.mkdirSync(path.join(armState, ".memro"), { recursive: true });
      fs.writeFileSync(path.join(armState, ".memro", "local.json"), JSON.stringify({ enabled: false }));
      fs.writeFileSync(path.join(armState, ".memro", "credentials.json"), JSON.stringify({ api_url: api, api_key: "test-key" }));

      const inputSession = `prompt-${arm}-${peerCount}`;
      const session = sessionOf({ session_id: inputSession }, "codex");
      const values = [];
      let scanMs = null;
      for (let i = 0; i < warmups + samples; i++) {
        const input = { hook_event_name: "UserPromptSubmit", session_id: inputSession, cwd: f.current,
          prompt: "Continue the latency benchmark task" };
        const scanStartedAt = i === 0 && arm === "with-detached-conflict-scan" ? Date.now() : 0;
        const start = process.hrtime.bigint();
        await handle(input, cfg, "codex");
        const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
        if (i >= warmups) values.push(elapsed);
        // Let the detached worker finish its one scan before measuring the
        // steady-state hook path. The worker is intentionally outside the hook
        // latency budget; measuring a tight synthetic prompt loop while a
        // merge-tree scan competes for CPU would conflate the two costs.
        if (i === 0 && arm === "with-detached-conflict-scan") {
          await waitForWorker(path.join(armState, ".memro", "hooks", `conflict-scan-${session.replace(/[^\w-]/g, "_")}.lock`));
          scanMs = Date.now() - scanStartedAt;
        }
      }
      resultRows.push({ workload: independent ? "independent" : "overlapping", peers: peerCount, arm, samples, p50_ms: round(percentile(values, 0.5)), p95_ms: round(percentile(values, 0.95)),
        min_ms: round(Math.min(...values)), max_ms: round(Math.max(...values)), scan_ms: scanMs, route_calls: routeStats });
      if (arm === "with-detached-conflict-scan") {
        await waitForWorker(path.join(armState, ".memro", "hooks", `conflict-scan-${session.replace(/[^\w-]/g, "_")}.lock`));
      }
    }
  }
} finally {
  await new Promise((resolve) => apiServer.close(resolve));
  for (const entry of fs.readdirSync(TEMP)) {
    const full = path.join(TEMP, entry);
    try {
      if (fs.existsSync(path.join(full, ".git"))) {
        for (const wt of fs.readdirSync(TEMP).filter((name) => name.startsWith("current-") || name.startsWith("peer-"))) {
          try { git(full, "worktree", "remove", "--force", path.join(TEMP, wt)); } catch { /* already removed */ }
        }
      }
    } catch { /* best effort cleanup */ }
  }
  fs.rmSync(TEMP, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.MEMRO_HOME; else process.env.MEMRO_HOME = savedHome;
  if (savedDisable === undefined) delete process.env.MEMRO_DISABLE_CONFLICT_SCAN; else process.env.MEMRO_DISABLE_CONFLICT_SCAN = savedDisable;
  if (savedApi === undefined) delete process.env.MEMRO_API_URL; else process.env.MEMRO_API_URL = savedApi;
  if (savedKey === undefined) delete process.env.MEMRO_API_KEY; else process.env.MEMRO_API_KEY = savedKey;
  if (savedRulesCache === undefined) delete process.env.MEMRO_DISABLE_RULES_CACHE; else process.env.MEMRO_DISABLE_RULES_CACHE = savedRulesCache;
}

const table = ["workload other-live-agents arm samples p50-ms p95-ms min-ms max-ms scan-ms route-calls",
  ...resultRows.map((row) => `${row.workload} ${row.peers} ${row.arm} ${row.samples} ${row.p50_ms} ${row.p95_ms} ${row.min_ms} ${row.max_ms} ${row.scan_ms ?? "-"} ${JSON.stringify(row.route_calls)}`)].join("\n");
console.log(table);
if (outFile) fs.writeFileSync(path.resolve(outFile), JSON.stringify({ platform: process.platform, node: process.version, warmups, results: resultRows }, null, 2) + "\n");
