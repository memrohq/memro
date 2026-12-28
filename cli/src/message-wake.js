// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import { spawn } from "./child.js";
import { deliverToWindow } from "./remote-runner.js";
import { fileURLToPath, pathToFileURL } from "node:url";

const MESSAGE_WAKE = "You have a new Memro message available in your inbox. Keep working on your current task; only change direction if the user explicitly asks you to.";

export function messageWakeOutcomes(intents = [], runs = [], deliver = deliverToWindow) {
  const idle = new Map(runs.filter((run) => run.state === "idle" && run.workspace?.verified === true)
    .map((run) => [run.session_id, run]));
  const bySession = new Map();
  for (const item of intents) {
    const target = /^inbox\/(.+)$/.exec(String(item.resource || ""))?.[1];
    if (!target || !idle.has(target) || !item.id) continue;
    if (!bySession.has(target)) bySession.set(target, []);
    bySession.get(target).push(item.id);
  }
  const outcomes = [];
  for (const [session, ids] of bySession) {
    let status = "not-issued";
    try { status = deliver(idle.get(session), MESSAGE_WAKE)?.status || status; } catch { status = "not-issued"; }
    for (const id of ids) outcomes.push({ id, status });
  }
  return outcomes;
}

export function startMessageWake(options, script = "./message-wake.js") {
  return new Promise((resolve) => {
    try {
      const child = spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], { stdio: ["pipe", "pipe", "ignore"] });
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.once("error", () => resolve(null));
      child.once("close", (code) => {
        if (code !== 0) return resolve(null);
        try { resolve(JSON.parse(output)); } catch { resolve(null); }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(options));
    } catch { resolve(null); }
  });
}

async function main(stdin = process.stdin) {
  let text = "";
  for await (const chunk of stdin) text += chunk;
  try {
    const options = JSON.parse(text);
    process.stdout.write(JSON.stringify(messageWakeOutcomes(options.intents, options.runs)));
    return 0;
  } catch { return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
