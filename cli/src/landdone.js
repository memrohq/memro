// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "./child.js";

const stopped = new Set(["finished", "stopped", "crashed"]);

export function normalizeCheckout(value, platform = process.platform, realpath = fs.realpathSync.native) {
  const pathApi = platform === "win32" ? path.win32 : path;
  let resolved;
  try { resolved = realpath(value); }
  catch { resolved = pathApi.resolve(value); }
  const normalized = pathApi.resolve(resolved).replace(/\\/g, "/");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function sameCheckout(left, right, platform = process.platform, realpath = fs.realpathSync.native) {
  return normalizeCheckout(left, platform, realpath) === normalizeCheckout(right, platform, realpath);
}

function withinCheckout(cwd, top, platform) {
  const current = normalizeCheckout(cwd, platform);
  const root = normalizeCheckout(top, platform).replace(/\/$/, "");
  return current === root || current.startsWith(`${root}/`);
}

function checkoutOf(claim) {
  return claim.status?.checkout || claim.status?.checkout_tag || claim.status?.worktree ||
    claim.intent?.match(/\[([^\]]+)\]/)?.[1]?.split(" [memro-")[0] || "";
}

/** Remove a clean landed worktree after checking the live agent board again. */
export async function landDone({ top, mainDir, branch, session, cwd, gitAt, activeClaims, platform = process.platform }) {
  gitAt ||= (directory, ...args) => execFileSync("git", args, {
    cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (sameCheckout(top, mainDir, platform)) throw new Error("Refusing to remove the main checkout.");
  if (gitAt(top, "status", "--porcelain")) {
    throw new Error("The worktree has uncommitted or untracked files; keeping it.");
  }
  const tip = gitAt(top, "rev-parse", "HEAD");
  try { gitAt(mainDir, "merge-base", "--is-ancestor", tip, "HEAD"); }
  catch { throw new Error(`The landed branch tip ${tip.slice(0, 12)} is not in the main checkout; keeping the worktree.`); }
  const peer = activeClaims.find((claim) => {
    const checkout = checkoutOf(claim).split("@")[0];
    return claim.resource?.startsWith("agents/") && claim.session_id !== session &&
      !stopped.has(claim.status?.state) && checkout && sameCheckout(checkout, top, platform);
  });
  if (peer) throw new Error(`Live agent ${peer.session_id || peer.resource} is using this worktree; keeping it.`);

  if (platform === "win32" && withinCheckout(cwd, top, platform)) {
    console.log(`On Windows, this terminal is inside the worktree. cd ${JSON.stringify(mainDir)}, then run: git worktree remove ${JSON.stringify(top)}`);
    return;
  }
  gitAt(mainDir, "worktree", "remove", top);
  gitAt(mainDir, "branch", "-d", branch);
  console.log(`Removed worktree ${top} and local branch ${branch}.`);
  if (withinCheckout(cwd, top, platform)) console.log(`cd ${JSON.stringify(mainDir)}`);
}

// tsc uses file(line,column). Go, pyright and mypy use file:line[:column].
// TS2554 can omit the callee, so inspect the indicated line inside the
// worktree. Show symbol names without printing the source line.
export function checkLocations(top, output) {
  const locations = [];
  const root = path.resolve(top);
  for (const line of output.split(/\r?\n/)) {
    const hit = line.match(/^\s*(.+?\.(?:[cm]?[jt]sx?|pyi?|go))(?::(\d+)(?::\d+)?|\((\d+),\d+\))\s*[:\-]\s*(.*)$/i);
    if (!hit) continue;
    const file = path.resolve(root, hit[1].replace(/\\/g, "/"));
    const relative = path.relative(root, file);
    if (relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
    const number = Number(hit[2] || hit[3]);
    const symbols = new Set();
    for (const m of hit[4].matchAll(/(?:call to |undefined: |(?:for|function|argument to) ["'])(?:\w+\.)*([A-Za-z_$][\w$]*)/g)) symbols.add(m[1]);
    try {
      if (withinCheckout(fs.realpathSync(file), root, process.platform) && fs.statSync(file).size <= 1024 * 1024) {
        const source = fs.readFileSync(file, "utf8").split("\n")[number - 1] || "";
        for (const m of source.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
          if (!/^(if|for|switch|while|return|func|function|catch)$/.test(m[1])) symbols.add(m[1]);
        }
      }
    } catch { /* Generated files can disappear after the check. */ }
    locations.push({ file: relative.replace(/\\/g, "/"), number, symbols: [...symbols] });
    if (locations.length === 12) break;
  }
  return locations;
}

// A fast-forward retains the source branch in the target reflog even after
// --done removes its ref. Match the landing's diff against the diagnostic.
export function landCheckContext({ top, target, base, output, handoff }) {
  const locations = checkLocations(top, output);
  const symbols = new Set(locations.flatMap((item) => item.symbols));
  const files = new Set(locations.map((item) => item.file));
  const messages = locations.map(({ file, number, symbols }) =>
    file + ":" + number + (symbols.length ? " (" + symbols.join(", ") + ")" : ""));
  const git = (...args) => execFileSync("git", args, { cwd: top, timeout: 1500, encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 2 * 1024 * 1024 });
  try {
    const entries = git("reflog", "show", "-n", "16", "--format=%H%x09%gs", "refs/heads/" + target).trim().split("\n");
    let checked = 0;
    for (let i = 0; locations.length && i + 1 < entries.length && checked < 5; i++) {
      const [tip, action] = entries[i].split("\t");
      if (tip === base) break;
      const name = action?.match(/^merge (.+): Fast-forward/)?.[1];
      if (!name) continue;
      checked++;
      const previous = entries[i + 1].split("\t")[0];
      const diff = git("-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "-U0", previous, tip);
      let file = "";
      const related = new Set();
      for (const line of diff.split("\n")) {
        if (line.startsWith("+++ b/")) file = line.slice(6);
        else if (line.startsWith("--- a/")) file = line.slice(6);
        else if (/\.(?:[cm]?[jt]sx?|pyi?|go)$/i.test(file) && /^[+-]/.test(line)) {
          const matches = (line.match(/[A-Za-z_$][\w$]*/g) || []).filter((word) => symbols.has(word));
          if (matches.length) related.add(file + " (" + [...new Set(matches)].join(", ") + ")");
          else if (files.has(file)) related.add(file);
        }
      }
      if (related.size) messages.push("Recent landing " + name + " changed " + [...related].slice(0, 6).join(", "));
    }
  } catch { /* Reflogs may be unavailable in this clone. */ }
  if (messages.length === locations.length) {
    const previous = handoff?.match(/ landed ([^\s:]+):/)?.[1];
    messages.push(previous ? "Last handoff was " + previous + " (involvement unverified)." : "No matching recent landing found.");
  }
  return messages.join("\n");
}
