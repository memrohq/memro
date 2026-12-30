// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { execFileSync, spawnSync } from "../src/child.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const hookFile = path.resolve(process.argv[2] || "../src/hook.js");
const sampleCount = Number(process.argv[3]) || 50;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-hook-latency-"));
const repo = path.join(root, "repo");
const home = path.join(root, "home");
const hooks = path.join(home, ".memro", "hooks");
fs.mkdirSync(repo); fs.mkdirSync(hooks, { recursive: true });
fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ enabled: false }));
const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
git("init", "-q", "-b", "main"); git("config", "user.name", "Bench"); git("config", "user.email", "bench@example.com");
fs.writeFileSync(path.join(repo, "file.txt"), "base\n"); git("add", "."); git("commit", "-qm", "base");
git("remote", "add", "origin", "https://github.com/example/repo.git");
git("update-ref", "refs/remotes/origin/main", "HEAD");
git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

const child = `
  import { performance } from 'node:perf_hooks';
  const { handle } = await import(${JSON.stringify(pathToFileURL(hookFile).href)});
  globalThis.fetch = async (url, init = {}) => ({ ok: true, status: 200, json: async () =>
    new URL(url).pathname === '/coordination/active' ? { claims: [], intents: [] } : { granted: true } });
  const type = process.env.BENCH_TYPE;
  const session_id = 'bench-' + type;
  const cfg = { api: 'https://bench.invalid', apiKey: 'test' };
  const base = { session_id, cwd: process.env.BENCH_REPO };
  if (process.env.BENCH_SETUP === '1')
    await handle({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'Measure hook latency' }, cfg, 'codex');
  const event = type === 'prompt' ? { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'Measure hook latency' }
    : type === 'pre' ? { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } }
    : { ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: 'ok' };
  const started = performance.now();
  await handle(event, cfg, 'codex');
  process.stdout.write(String(performance.now() - started));
`;
const samples = { prompt: [], pre: [], post: [] };
try {
  for (const type of Object.keys(samples)) for (let i = 0; i < sampleCount; i++) {
    const env = { ...process.env, HOME: home, USERPROFILE: home, MEMRO_HOOKS_DIR: hooks,
      BENCH_TYPE: type, BENCH_INDEX: String(i), BENCH_SETUP: type !== "prompt" && i === 0 ? "1" : "0", BENCH_REPO: repo,
      GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
    delete env.HERDR_ENV;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
      cwd: repo, encoding: "utf8", timeout: 30_000,
      env,
    });
    if (result.error || result.status !== 0) throw result.error || new Error(result.stderr || `bench child exited ${result.status}`);
    samples[type].push(Number(result.stdout));
    if ((i + 1) % 10 === 0 || sampleCount === 1) process.stderr.write(`${type}: ${i + 1}/${sampleCount}\n`);
  }
  for (const values of Object.values(samples)) values.sort((a, b) => a - b);
  const percentile = (values, p) => values[Math.ceil(values.length * p) - 1];
  for (const [type, values] of Object.entries(samples)) {
    process.stdout.write(`${type}: p50=${percentile(values, .5).toFixed(1)}ms p95=${percentile(values, .95).toFixed(1)}ms n=${values.length}\n`);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
