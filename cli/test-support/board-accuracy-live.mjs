#!/usr/bin/env node
// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Local-only sampler. It compares structured Memro leases with Herdr's own
// agent-state detector and stores state labels only (no pane output/content).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "../src/child.js";

const API = process.env.MEMRO_API_URL || "https://api.memro.co";
const CREDENTIALS = path.join(os.homedir(), ".memro", "credentials.json");
const OUT = path.join(os.homedir(), ".memro", "hooks", "board-accuracy.json");
const LIVE_STATES = ["working", "idle", "blocked", "done", "unknown"];
const HERDR_TO_BOARD = { working: "working", idle: "idle", blocked: "waiting_for_you", done: "finished", unknown: "offline" };

export function observeHerdrState(pane, run = execFileSync) {
  for (const state of LIVE_STATES) {
    try {
      run("herdr", ["agent", "wait", pane, "--until", state, "--timeout", "1"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 1500, windowsHide: true,
      });
      return HERDR_TO_BOARD[state];
    } catch (error) {
      const details = `${error.stderr || ""} ${error.message || ""}`;
      if (/elevated server|access is denied|permission denied|connection refused|not connected/i.test(details)) throw error;
      if (error.status === null && error.killed) throw error;
    }
  }
  return "unknown";
}

export function tallyAccuracy(samples) {
  const byState = {};
  for (const sample of samples) {
    const actual = sample.actual;
    if (!actual || actual === "unknown") continue;
    const row = byState[actual] || (byState[actual] = { samples: 0, correct: 0, percent_correct: 0 });
    row.samples++;
    if (sample.board === actual) row.correct++;
  }
  for (const row of Object.values(byState)) row.percent_correct = Math.round(100 * row.correct / row.samples * 10) / 10;
  return byState;
}

const readCredentials = () => {
  try { return JSON.parse(fs.readFileSync(CREDENTIALS, "utf8")); } catch { return {}; }
};
const sessionPrefix = (session) => (String(session).split(":").at(-1) || "").toLowerCase();
const hasSession = (agent, session) => {
  const expected = sessionPrefix(session);
  const actual = String(agent.agent_session?.value || "").toLowerCase();
  return expected.length >= 8 && (actual === expected || actual.startsWith(`${expected}-`));
};

async function main() {
  const args = process.argv.slice(2);
  const value = (name, fallback) => {
    const i = args.indexOf(name);
    return i < 0 ? fallback : Number(args[i + 1]);
  };
  const durationMs = value("--duration-minutes", 30) * 60_000;
  const intervalMs = value("--interval-seconds", 30) * 1000;
  const output = args.includes("--out") ? path.resolve(args[args.indexOf("--out") + 1]) : OUT;
  const creds = readCredentials();
  const key = process.env.MEMRO_API_KEY || creds.api_key;
  const api = creds.api_url || API;
  if (!key) throw new Error("Set MEMRO_API_KEY or connect this machine with `memro-cli connect`.");
  if (!(durationMs > 0) || !(intervalMs > 0)) throw new Error("Duration and interval must be positive.");
  const started = Date.now();
  const samples = [];
  let polls = 0;
  for (;;) {
    const [boardRes, agentRaw] = await Promise.all([
      fetch(`${api}/coordination/active`, { headers: { Authorization: `Bearer ${key}` } }),
      Promise.resolve().then(() => execFileSync("herdr", ["agent", "list"], { encoding: "utf8", timeout: 5000, windowsHide: true })),
    ]);
    if (!boardRes.ok) throw new Error(`Memro active list returned ${boardRes.status}.`);
    const board = await boardRes.json();
    const parsed = JSON.parse(agentRaw || "{}");
    const agents = parsed.result?.agents || parsed.agents || [];
    const bySession = (board.claims || []).filter((c) => c.resource?.startsWith("agents/") && c.status);
    const at = new Date().toISOString();
    for (const claim of bySession) {
      const status = claim.status;
      if (status.workspace?.kind !== "herdr" || status.workspace.verified !== true) continue;
      const agent = agents.find((candidate) => hasSession(candidate, claim.session_id));
      const actual = agent ? observeHerdrState(agent.pane_id) : "offline";
      samples.push({ at, session: claim.session_id, board: status.state, actual });
    }
    polls++;
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const report = {
      started_at: new Date(started).toISOString(),
      sampled_at: at,
      duration_minutes: durationMs / 60_000,
      interval_seconds: intervalMs / 1000,
      elapsed_seconds: Math.round((Date.now() - started) / 1000),
      polls,
      samples: samples.length,
      by_state: tallyAccuracy(samples),
      observations: samples,
    };
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    if ((polls - 1) * intervalMs >= durationMs) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const final = JSON.parse(fs.readFileSync(output, "utf8"));
  process.stdout.write(`${JSON.stringify({ output, samples: final.samples, by_state: final.by_state }, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
