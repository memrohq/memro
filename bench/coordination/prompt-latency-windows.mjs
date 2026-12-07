#!/usr/bin/env node
// Measure the complete Memro UserPromptSubmit hook on Windows with local Git
// worktrees and a deterministic cloud active-claims response.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "memro-prompt-latency-"));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const samples = Math.max(5, Number(option("--samples", 15)) || 15);
const warmups = Math.max(1, Number(option("--warmups", 3)) || 3);
const outFile = option("--out", "");
const stateDir = path.resolve(option("--state-dir", path.join(TEMP, "memro-home")));
process.env.MEMRO_HOME = stateDir;
fs.mkdirSync(path.join(stateDir, ".memro"), { recursive: true });
fs.writeFileSync(path.join(stateDir, ".memro", "local.json"), JSON.stringify({ enabled: false }));

const git = (cwd, ...gitArgs) => execFileSync("git", ["-c", "user.name=Latency benchmark", "-c", "user.email=latency@example.test", ...gitArgs], {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
}).trim();
const percentile = (values, fraction) => {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(ordered.length * fraction) - 1)];
};
const round = (n) => Math.round(n * 100) / 100;

function fixture(peerCount) {
  const repo = path.join(TEMP, `repo-${peerCount}`);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "https://example.test/bench/prompt-latency.git");
  fs.mkdirSync(path.join(repo, "src"));
  const target = path.join(repo, "src", "task.js");
  fs.writeFileSync(target, 'export const shared = "base";\n');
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
    fs.writeFileSync(path.join(dir, "src", "task.js"), `export const shared = "peer-${i}";\n`);
    peers.push({ dir, branch: `peer/${peerCount}/${i}`, session_id: `peer-${peerCount}-${i}` });
  }
  return { repo, current, currentBranch: `current/${peerCount}`, peers };
}

const workspaceStatus = (agent, branch) => ({
  v: 1,
  state: "working",
  branch,
  repo: "prompt-latency",
  repo_id: "prompt-latency-repo",
  checkout: `${agent.dir.replaceAll("\\", "/")}@${os.hostname()}`,
  changed_files: [{ path: "prompt-latency/src/task.js", lines: ["1-1"] }],
});

const { handle, sessionOf } = await import("../../cli/src/hook.js");
const cfg = { api: "https://api.test", apiKey: "test-key" };
const resultRows = [];
const savedFetch = globalThis.fetch;
try {
  for (const peerCount of [0, 2, 5]) {
    const f = fixture(peerCount);
    const own = { dir: f.current };
    const inputSession = `prompt-${peerCount}`;
    const session = sessionOf({ session_id: inputSession }, "codex");
    const claims = [
      { resource: `agents/${session}`, session_id: session, repo_id: "prompt-latency-repo", status: workspaceStatus(own, f.currentBranch) },
      ...f.peers.map((peer) => ({ resource: `agents/${peer.session_id}`, session_id: peer.session_id,
        repo_id: "prompt-latency-repo", status: workspaceStatus(peer, peer.branch) })),
    ];
    globalThis.fetch = async (url) => {
      const route = new URL(url).pathname;
      return { ok: true, json: async () => route === "/coordination/active" ? { claims, intents: [] }
        : route === "/coordination/conflict-notice" ? { notified: true }
          : route === "/coordination/intent" ? { id: "latency-intent" } : { granted: true } };
    };
    const values = [];
    for (let i = 0; i < warmups + samples; i++) {
      const input = { hook_event_name: "UserPromptSubmit", session_id: inputSession, cwd: f.current,
        prompt: "Continue the latency benchmark task" };
      const start = process.hrtime.bigint();
      await handle(input, cfg, "codex");
      const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
      if (i >= warmups) values.push(elapsed);
    }
    resultRows.push({ peers: peerCount, samples, p50_ms: round(percentile(values, 0.5)), p95_ms: round(percentile(values, 0.95)),
      min_ms: round(Math.min(...values)), max_ms: round(Math.max(...values)), median_ms: round(percentile(values, 0.5)) });
  }
} finally {
  globalThis.fetch = savedFetch;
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
}

const table = ["other-live-agents samples p50-ms p95-ms min-ms max-ms",
  ...resultRows.map((row) => `${row.peers} ${row.samples} ${row.p50_ms} ${row.p95_ms} ${row.min_ms} ${row.max_ms}`)].join("\n");
console.log(table);
if (outFile) fs.writeFileSync(path.resolve(outFile), JSON.stringify({ platform: process.platform, node: process.version, warmups, results: resultRows }, null, 2) + "\n");
