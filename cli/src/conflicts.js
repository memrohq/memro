import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { changedRanges, readState, setConflicts as persistConflicts } from "./status.js";
import { firstPlanPrompt, pathsMentionedInPrompt, planPrompt, planRepoKey } from "./plan.js";
import { memroHome } from "./home.js";

const MAX_FILES = 100;
const MAX_RANGES = 20;
const PAIR_RESOURCE = "coordination/conflict-pair";
const NOTIFY_EVERY_MS = 60 * 60 * 1000;

const run = (cwd, args, options = {}) => execFileSync("git", args, {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, ...options,
}).trim();

function debugFailure(operation, detail = "") {
  try {
    const file = path.join(process.env.MEMRO_HOOKS_DIR || path.join(memroHome(), ".memro", "hooks"), "log.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), component: "conflict-prediction", outcome: "unavailable", operation, detail: String(detail).slice(0, 180) }) + "\n", { mode: 0o600 });
  } catch { /* diagnostics must never block an edit */ }
}

export function gitTop(cwd) {
  try { return run(cwd, ["rev-parse", "--show-toplevel"]); } catch (error) { debugFailure("git-top", error.code || error.message); return ""; }
}

function gitCommon(cwd) {
  try { return path.resolve(run(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])); } catch { return ""; }
}

export function branchAt(cwd) {
  try { return run(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]); } catch { return ""; }
}

export function checkoutTag(cwd, host = os.hostname()) {
  const top = gitTop(cwd);
  return top ? `${top.replace(/\\/g, "/")}@${host}` : "";
}

const statusOf = (claim) => {
  if (claim?.status && typeof claim.status === "object") return claim.status;
  const text = claim?.reason || claim?.intent || "";
  if (typeof text === "object") return text;
  try { return JSON.parse(text); } catch { return {}; }
};

export function statusAgent(claim) {
  const status = statusOf(claim);
  const session = claim?.session_id || status.session_id || "";
  const checkout = status.checkout || status.checkout_tag || status.worktree_tag || status.worktree || "";
  const branch = status.branch || status.branch_name || "";
  const repoID = status.repo_id || claim?.repo_id || "";
  return {
    session,
    checkout: String(checkout),
    branch: String(branch),
    repo_id: String(repoID),
    changed_files: sanitizeChangedFiles(status.changed_files),
  };
}

const GIT_WRITE_SUBCOMMANDS = new Set(["add", "commit", "reset", "stash", "checkout", "restore", "rebase", "merge", "push"]);
const SHELL_TOOL_NAMES = new Set(["bash", "shell", "exec_command", "local_shell", "powershell", "pwsh", "terminal", "shell_command", "run_in_terminal", "run_shell_command"]);
const unquote = (word) => word.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_m, double, single) => double ?? single);

export function shellCommand(input = {}) {
  if (!SHELL_TOOL_NAMES.has(String(input.tool_name || "").toLowerCase())) return "";
  const toolInput = input.tool_input || {};
  const value = toolInput.command ?? toolInput.command_line ?? toolInput.commandLine ?? toolInput.script ?? toolInput.code;
  if (Array.isArray(value)) return value.map((part) => String(part)).join(" ");
  if (value && typeof value === "object") return String(value.command || value.script || "");
  return String(value || "");
}

/** Locate the worktrees targeted by git write commands in a shell command. */
export function gitWriteTargets(command = "", cwd = process.cwd()) {
  const out = [];
  let dir = cwd;
  for (const segment of String(command).split(/&&|\|\||[;|\n]/)) {
    const words = (segment.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) || []).map(unquote);
    if (!words.length) continue;
    const first = path.basename(words[0]).replace(/\.exe$/i, "").toLowerCase();
    if (first === "cd") {
      const target = words[1] || "";
      if (target && target !== "-" && !/[$`~*?]/.test(target)) dir = path.resolve(dir, target);
      continue;
    }
    if (first !== "git") continue;
    let targetDir = dir;
    let index = 1;
    while (index < words.length && words[index].startsWith("-")) {
      const flag = words[index++];
      if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(flag)) {
        const value = words[index++];
        if (flag === "-C" && value) targetDir = path.resolve(dir, value);
      }
    }
    const operation = (words[index] || "").toLowerCase();
    if (!GIT_WRITE_SUBCOMMANDS.has(operation)) continue;
    const args = words.slice(index + 1);
    if ((operation === "stash" && ["list", "show"].includes(args[0]))
        || (operation === "push" && args.includes("--dry-run"))
        || (operation === "add" && args.includes("--dry-run"))) continue;
    out.push({ operation, cwd: targetDir, command: segment.trim() });
  }
  return out;
}

const canonicalCheckout = (value = "") => String(value).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** Return the live owner of any worktree a git write would mutate. */
export function ownedWorktreeWrite({ command, cwd = process.cwd(), sessionId = "", claims = [], approved = false }) {
  if (approved) return null;
  for (const target of gitWriteTargets(command, cwd)) {
    const root = gitTop(target.cwd);
    if (!root) continue;
    const here = canonicalCheckout(checkoutTag(root));
    for (const claim of claims) {
      if (!String(claim.resource || "").startsWith("agents/")) continue;
      const agent = statusAgent(claim);
      if (!agent.session || agent.session === sessionId || !agent.checkout) continue;
      if (canonicalCheckout(agent.checkout) === here) {
        return { owner: agent.session, branch: agent.branch || branchAt(target.cwd), operation: target.operation, checkout: agent.checkout, command: target.command };
      }
    }
  }
  return null;
}

export function sanitizeChangedFiles(files) {
  if (!Array.isArray(files)) return [];
  return files.slice(0, MAX_FILES).flatMap((file) => {
    if (!file || typeof file.path !== "string" || !Array.isArray(file.lines)) return [];
    const lines = file.lines.slice(0, MAX_RANGES).filter((line) => typeof line === "string" && /^\d+-\d+$/.test(line));
    return lines.length ? [{ path: file.path.replace(/\\/g, "/"), lines }] : [];
  });
}

function parseRange(start, count) {
  const first = Number(start);
  const size = Number(count);
  return { start: first, end: size ? first + size - 1 : first };
}

/** Parse only file paths, changed line ranges and diff function headers. */
export function parseDiffRanges(diff) {
  const files = new Map();
  let current = "";
  for (const line of String(diff).split(/\r?\n/)) {
    const file = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (file) {
      current = file[2].replace(/\\/g, "/");
      if (!files.has(current)) files.set(current, []);
      continue;
    }
    if (!current) continue;
    const hunk = line.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s+(.*))?$/);
    if (!hunk) continue;
    const { start, end } = parseRange(hunk[2], hunk[3] ?? 1);
    const range = `${start}-${end}`;
    const fn = functionFromContext(hunk[4] || "");
    files.get(current).push({ lines: range, ...(fn && { function: fn }) });
  }
  return [...files].filter(([, ranges]) => ranges.length).map(([path, ranges]) => ({
    path,
    lines: [...new Set(ranges.map((r) => r.lines))].slice(0, MAX_RANGES),
    functions: [...new Set(ranges.map((r) => r.function).filter(Boolean))].slice(0, MAX_RANGES),
  })).slice(0, MAX_FILES);
}

function functionFromContext(context) {
  const text = String(context).trim();
  const patterns = [
    /\bfunction\s+([\w$]+)/,
    /\b(?:const|let|var)\s+([\w$]+)\s*=/,
    /\bfunc\s+(?:\([^)]*\)\s*)?([\w$]+)/,
    /\bdef\s+([\w$]+)/,
    /\b([\w$]+)\s*\([^)]*\)\s*(?:\{|=>)/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return "";
}

const decodeRange = (line) => {
  const match = String(line).match(/^(\d+)-(\d+)$/);
  return match ? { start: Number(match[1]), end: Number(match[2]) } : null;
};

export function rangesOverlap(a, b) {
  const left = decodeRange(a);
  const right = decodeRange(b);
  return Boolean(left && right && left.start <= right.end && right.start <= left.end);
}

/** Cross-machine prediction. Inputs contain paths and line numbers, never source. */
export function rangeOverlaps(first = [], second = []) {
  const right = new Map(second.map((entry) => [entry.path.replace(/\\/g, "/"), entry.lines || []]));
  const files = [];
  for (const left of first) {
    const path = left.path.replace(/\\/g, "/");
    const other = right.get(path) || [];
    const lines = [...new Set((left.lines || []).flatMap((a) => other.filter((b) => rangesOverlap(a, b))))];
    if (lines.length) files.push({ path, lines: lines.slice(0, MAX_RANGES) });
  }
  return files.slice(0, MAX_FILES);
}

function snapshotWorktree(cwd) {
  const head = run(cwd, ["rev-parse", "HEAD"]);
  const dirty = run(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  if (!dirty) return { ref: head, owned: false };
  const index = path.join(os.tmpdir(), `memro-conflict-index-${process.pid}-${crypto.randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    run(cwd, ["read-tree", head], { env });
    run(cwd, ["add", "-A", "--", "."], { env });
    const tree = run(cwd, ["write-tree"], { env });
    const ref = run(cwd, ["-c", "user.name=Memro", "-c", "user.email=memro@localhost", "commit-tree", tree, "-p", head, "-m", "Memro conflict snapshot"]);
    return { ref, owned: true };
  } finally {
    fs.rmSync(index, { force: true });
    fs.rmSync(`${index}.lock`, { force: true });
  }
}

function conflictFiles(cwd, left, right) {
  const result = spawnSync("git", ["merge-tree", "--write-tree", "--messages", left, right], {
    cwd, encoding: "utf8", timeout: 20_000, windowsHide: true,
  });
  if (result.error || result.status === null) { debugFailure("merge-tree", result.error?.code || result.error?.message || "timeout"); return { ok: false, files: [] }; }
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const files = [...output.matchAll(/^CONFLICT \([^)]*\): Merge conflict in (.+)$/gm)].map((m) => m[1].replace(/\\/g, "/"));
  if (result.status !== 0 && result.status !== 1 && !files.length) debugFailure("merge-tree", `exit ${result.status}`);
  return { ok: result.status === 0, files: [...new Set(files)] };
}

function diffRanges(cwd, base, head) {
  try {
    return parseDiffRanges(run(cwd, ["diff", "--no-ext-diff", "--no-color", "--unified=0", base, head, "--"]));
  } catch { return []; }
}

/** Changed paths for a committed branch, in the same content-free range shape as status v1. */
export function rangesBetween(cwd, base, head) {
  const common = mergeBase(cwd, base, head) || base;
  return diffRanges(cwd, common, head).map(({ path, lines }) => ({ path: `${repoName(cwd)}/${path}`, lines }));
}

function diffFunctions(cwd, base, head) {
  try {
    return parseDiffRanges(run(cwd, ["diff", "--no-ext-diff", "--no-color", "--function-context", "--unified=0", base, head, "--"]))
      .map(({ path, functions }) => ({ path, functions }));
  } catch { return []; }
}

function functionsAtRanges(cwd, refs, files) {
  const names = new Map();
  for (const file of files) {
    const found = [];
    for (const ref of refs) {
      let source = "";
      try { source = run(cwd, ["show", `${ref}:${file.path}`]); } catch { continue; }
      const lines = source.split(/\r?\n/);
      for (const range of file.lines || []) {
        const start = Number(String(range).split("-")[0]) || 1;
        for (let index = Math.min(start - 1, lines.length - 1); index >= Math.max(0, start - 30); index--) {
          const context = lines[index].trim();
          const match = context.match(/\bfunc\s+(?:\([^)]*\)\s*)?([\w$]+)/)
            || context.match(/\b(?:function|def)\s+([\w$]+)/)
            || context.match(/\b(?:const|let|var)\s+([\w$]+)\s*=/);
          if (match) { found.push(match[1]); break; }
        }
      }
    }
    names.set(file.path, [...new Set(found)].slice(0, MAX_RANGES));
  }
  return names;
}

function mergeBase(cwd, left, right) {
  try { return run(cwd, ["merge-base", left, right]); } catch { return ""; }
}

function formatPaths(files, repo = "") {
  return files.map((file) => ({
    ...file,
    path: repo ? `${repo}/${file.path}`.replace(/\\/g, "/") : file.path,
  }));
}

function overlapRangesFromDiffs(cwd, left, right, conflicts) {
  const base = mergeBase(cwd, left, right);
  if (!base) return [];
  const a = diffRanges(cwd, base, left);
  const b = diffRanges(cwd, base, right);
  const functions = [...diffFunctions(cwd, base, left), ...diffFunctions(cwd, base, right)];
  const wanted = new Set(conflicts);
  const rangeFiles = rangeOverlaps(a.filter((x) => wanted.has(x.path)), b.filter((x) => wanted.has(x.path)));
  const sourceNames = functionsAtRanges(cwd, [left, right], rangeFiles);
  const overlaps = rangeFiles.map((file) => ({
    ...file,
    functions: [...new Set([...functions.filter((item) => item.path === file.path).flatMap((item) => item.functions || []), ...(sourceNames.get(file.path) || [])])],
  }));
  return overlaps.length ? overlaps : conflicts.map((path) => {
    const both = [...a, ...b].filter((x) => x.path === path).flatMap((x) => x.lines);
    return { path, lines: both.slice(0, MAX_RANGES) };
  });
}

function localCheckout(agent, cwd) {
  if (!agent.checkout) return "";
  const value = agent.checkout.replace(/\\/g, "/");
  const at = value.lastIndexOf("@");
  if (at < 0 || value.slice(at + 1).toLowerCase() !== os.hostname().toLowerCase()) return "";
  const dir = value.slice(0, at);
  const root = gitTop(dir);
  return root && gitCommon(cwd) && gitCommon(dir) === gitCommon(cwd) ? root : "";
}

function branchFor(agent, cwd) {
  return agent.branch || (localCheckout(agent, cwd) ? branchAt(localCheckout(agent, cwd)) : "");
}

function targetWorktree(cwd) {
  try {
    const rows = run(cwd, ["worktree", "list", "--porcelain"]).split(/\r?\n\r?\n/);
    for (const row of rows) {
      const dir = row.match(/^worktree (.+)$/m)?.[1];
      const branch = row.match(/^branch refs\/heads\/(.+)$/m)?.[1];
      if (dir && branch && gitCommon(dir) === gitCommon(cwd)) return { checkout: checkoutTag(dir), branch, dir };
    }
  } catch { /* no usable main worktree */ }
  return { checkout: "", branch: "", dir: "" };
}

function pairFileStatus(repo, files) {
  return formatPaths(files, repo);
}

function makeConflict({ withSession, branch, checkout, files, now, session = "" }) {
  const normalizedFiles = files.flatMap((file) => file.lines.map((lines) => ({ path: file.path, lines })));
  const previous = session ? readState(session).conflicts?.find((item) => item.with === withSession
    && JSON.stringify(item.files || []) === JSON.stringify(normalizedFiles)) : null;
  return {
    with: withSession,
    with_branch: branch || "unknown",
    with_checkout: checkout || "",
    files: normalizedFiles,
    since: previous?.since || new Date(now).toISOString(),
  };
}

function conflictMessage({ other, branch, files, target = "" }) {
  const details = files.map((file) => `${file.path}:${file.lines.join(",")}${file.functions?.length ? ` (${file.functions.join(", ")})` : ""}`).join(", ");
  if (target) return `Memro predicts a real merge conflict with ${target} in ${details}. Work on another task or coordinate with the other agent; after that branch lands, rebase onto it and rerun your tests.`;
  return `Memro predicts a real merge conflict with ${other}${branch ? ` (${branch})` : ""} in ${details}. Work on another task first or coordinate with memro send ${other}; after their branch lands, rebase onto it and rerun your tests.`;
}

/** Compare two worktrees with merge-tree, then describe only conflict ranges. */
export function predictLocalPair({ cwd, first, second, repo = "" }) {
  const root = gitTop(cwd);
  const firstRoot = localCheckout(first, cwd);
  const secondRoot = localCheckout(second, cwd);
  if (!root || !firstRoot || !secondRoot) return null;
  const a = snapshotWorktree(firstRoot);
  const b = snapshotWorktree(secondRoot);
  try {
    const merge = conflictFiles(root, a.ref, b.ref);
    if (!merge.ok && !merge.files.length) return null;
    if (!merge.files.length) return [];
    return pairFileStatus(repo, overlapRangesFromDiffs(root, a.ref, b.ref, merge.files));
  } finally {
    if (a.owned) try { run(root, ["update-ref", "-d", `refs/memro/conflicts/${a.ref}`]); } catch { /* snapshots are unreachable objects and will be pruned */ }
    if (b.owned) try { run(root, ["update-ref", "-d", `refs/memro/conflicts/${b.ref}`]); } catch { /* snapshots are unreachable objects and will be pruned */ }
  }
}

function repoName(cwd) {
  try {
    const remote = run(cwd, ["remote", "get-url", "origin"]);
    return remote.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).at(-1) || path.basename(gitTop(cwd));
  } catch { return path.basename(gitTop(cwd)); }
}

function findStatusClaim(claims, session) {
  return claims.find((c) => c.session_id === session && String(c.resource || "").startsWith("agents/"));
}

function fileRangesForAgent(agent, cwd) {
  if (agent.changed_files?.length) return agent.changed_files;
  const root = localCheckout(agent, cwd);
  if (!root) return [];
  const files = changedRanges(root);
  return files.length ? files : [];
}

/**
 * Run a conflict scan for one session. Same-machine branches use git merge-tree;
 * remote agents use only their content-free changed_files ranges.
 */
export async function detectConflicts({
  cwd,
  sessionId,
  claims = [],
  setConflicts,
  notify = async () => false,
  notifySelf = async () => false,
  now = Date.now(),
  repo = repoName(cwd),
}) {
  const root = gitTop(cwd);
  if (!root || !sessionId) return { conflicts: [], message: "" };
  const ownClaim = findStatusClaim(claims, sessionId);
  const own = { ...statusAgent(ownClaim), session: sessionId };
  own.checkout ||= checkoutTag(root);
  own.branch ||= branchAt(root);
  own.repo_id ||= ownClaim?.repo_id || "";
  own.changed_files = own.changed_files.length ? own.changed_files : fileRangesForAgent(own, root);

  const target = targetWorktree(root);
  const targetConflict = [];
  if (target.branch && target.dir && target.dir !== root) {
    const snapshot = snapshotWorktree(root);
    try {
      const merge = conflictFiles(root, target.branch, snapshot.ref);
      if (merge.files.length) {
        const files = overlapRangesFromDiffs(root, target.branch, snapshot.ref, merge.files);
        targetConflict.push(makeConflict({ withSession: `target:${target.branch}`, branch: target.branch, checkout: target.checkout,
          files: pairFileStatus(repo, files), now, session: sessionId }));
      }
    } finally {
      if (snapshot.owned) { /* snapshot commit remains unreachable and is reclaimed by git gc */ }
    }
  }

  const agentClaims = claims.filter((c) => String(c.resource || "").startsWith("agents/") && c.session_id !== sessionId);
  const conflicts = [...targetConflict];
  let firstMessage = targetConflict.length ? conflictMessage({ other: sessionId, files: targetConflict[0].files.map((f) => ({ path: f.path, lines: [f.lines], functions: [] })), target: target.branch }) : "";
  if (targetConflict.length && !(readState(sessionId).conflicts || []).some((item) => item.with === targetConflict[0].with)) {
    await notifySelf({ message: firstMessage, other: targetConflict[0].with, files: targetConflict[0].files }).catch(() => false);
  }
  for (const claim of agentClaims) {
    const other = statusAgent(claim);
    other.session = claim.session_id;
    if (!other.session || (own.repo_id && other.repo_id && own.repo_id !== other.repo_id)) continue;
    const otherRoot = localCheckout(other, root);
    const files = otherRoot
      ? predictLocalPair({ cwd: root, first: own, second: other, repo }) || []
      : rangeOverlaps(own.changed_files, other.changed_files);
    if (!files.length) continue;
    const conflict = makeConflict({ withSession: other.session, branch: other.branch || branchFor(other, root), checkout: other.checkout, files, now, session: sessionId });
    conflicts.push(conflict);
    const detail = conflictMessage({ other: other.session, branch: conflict.with_branch, files });
    if (!firstMessage) firstMessage = detail;
    const hadPair = (readState(sessionId).conflicts || []).some((item) => item.with === other.session);
    if (!hadPair) await notifySelf({ message: detail, other: other.session, files }).catch(() => false);
    const sharedDetail = conflictMessage({ other: other.session, branch: conflict.with_branch,
      files: files.map(({ path, lines }) => ({ path, lines })) });
    await notify({ other: other.session, resource: PAIR_RESOURCE, message: sharedDetail, files, branch: conflict.with_branch }).catch(() => false);
  }
  await (typeof setConflicts === "function" ? setConflicts : persistConflicts)(sessionId, conflicts);
  for (const claim of agentClaims) {
    const other = statusAgent(claim);
    const local = localCheckout(other, root);
    if (!local) continue;
    const reciprocal = conflicts.filter((conflict) => conflict.with === other.session).map((conflict) => ({
      ...conflict,
      with: sessionId,
      with_branch: own.branch,
      with_checkout: own.checkout,
      since: readState(other.session).conflicts?.find((item) => item.with === sessionId
        && JSON.stringify(item.files || []) === JSON.stringify(conflict.files))?.since || conflict.since,
    }));
    (typeof setConflicts === "function" ? setConflicts : persistConflicts)(other.session, reciprocal);
  }
  return { conflicts, message: firstMessage };
}

/** Coalesce edit bursts and provide a low-rate periodic safety scan. */
export function createConflictScheduler(scan, { debounceMs = 250, everyMs = 5000, timers = globalThis } = {}) {
  let pending = null;
  let latest = null;
  let lastInput = null;
  let running = false;
  let stopped = false;
  const run = async () => {
    if (running || stopped || !latest) return;
    running = true;
    const input = latest;
    latest = null;
    try { await scan(input); } finally { running = false; }
  };
  const changed = (input) => {
    lastInput = input;
    latest = input;
    if (pending) timers.clearTimeout(pending);
    pending = timers.setTimeout(() => { pending = null; void run(); }, debounceMs);
    pending.unref?.();
  };
  const interval = timers.setInterval(() => {
    if (!latest && lastInput) latest = lastInput;
    void run();
  }, everyMs);
  interval.unref?.();
  return {
    changed,
    scanNow: run,
    stop() { stopped = true; if (pending) timers.clearTimeout(pending); timers.clearInterval(interval); },
  };
}

/** Keep conflict prediction live while Memro's per-machine coordinator runs. */
export function startConflictMonitor({
  getClaims,
  cloud = null,
  fetchImpl = fetch,
  everyMs = 5000,
  debounceMs = 250,
  setConflicts,
  timers = globalThis,
}) {
  const notify = async ({ other, resource = PAIR_RESOURCE, message, branch = "" }) => {
    if (!cloud?.api || !cloud?.apiKey) return false;
    const response = await fetchImpl(`${cloud.api}/coordination/conflict-notice`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cloud.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resource, other_session: other, message: message.slice(0, 500), tool: "local-conflicts", session_id: currentSession }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    return (await response.json()).notified === true;
  };
  const notifySelf = async ({ message }) => {
    if (!cloud?.api || !cloud?.apiKey || !currentSession) return false;
    const response = await fetchImpl(`${cloud.api}/coordination/intent`, {
      method: "POST", headers: { Authorization: `Bearer ${cloud.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resource: `inbox/${currentSession}`, intent: message.slice(0, 500), tool: "local-conflicts", session_id: "memro-conflicts", ttl_seconds: 7200 }),
      signal: AbortSignal.timeout(3000),
    });
    return response.ok;
  };
  let currentSession = "";
  const scan = async () => {
    let claims = [];
    try { claims = await getClaims() || []; } catch { return; }
    for (const claim of claims.filter((item) => String(item.resource || "").startsWith("agents/"))) {
      const agent = statusAgent(claim);
      if (!agent.session || !agent.checkout) continue;
      const at = agent.checkout.lastIndexOf("@");
      if (at < 0 || agent.checkout.slice(at + 1).toLowerCase() !== os.hostname().toLowerCase()) continue;
      const cwd = gitTop(agent.checkout.slice(0, at));
      if (!cwd) continue;
      currentSession = agent.session;
      await detectConflicts({ cwd, sessionId: agent.session, claims, setConflicts, notify, notifySelf });
    }
  };
  const scheduler = createConflictScheduler(scan, { debounceMs, everyMs, timers });
  scheduler.changed({});
  return scheduler;
}

export const conflictNoticeResource = PAIR_RESOURCE;

const LOCAL_CHANGED = "/coordination/conflicts/changed";

function localSettings() {
  try { return JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", "local.json"), "utf8")); }
  catch { return {}; }
}

async function activeClaims(cfg, session) {
  const local = localSettings();
  const localUrl = local.enabled && local.port && local.token ? `http://127.0.0.1:${local.port}` : "";
  const deadline = Date.now() + 300;
  for (const base of [localUrl, cfg?.api].filter(Boolean)) {
    const token = base === localUrl ? local.token : cfg?.apiKey;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const response = await fetch(`${base}/coordination/active`, {
        headers: { Authorization: `Bearer ${token}`, "X-Session-Id": session },
        signal: AbortSignal.timeout(remaining),
      });
      if (response.ok) return (await response.json()).claims || [];
    } catch { /* coordination is advisory when offline */ }
  }
  return [];
}

function appendPromptContext(ctx, text) {
  if (!text) return ctx;
  const result = ctx || { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "" } };
  const output = result.hookSpecificOutput || (result.hookSpecificOutput = { hookEventName: "UserPromptSubmit", additionalContext: "" });
  output.additionalContext = [output.additionalContext, text].filter(Boolean).join("\n\n");
  return result;
}

async function detectCloudConflictsAtPrompt({ input, cfg, session, claims, publishStatus }) {
  if (localSettings().enabled || !cfg?.api || !input.cwd) return "";
  const hadConflicts = (readState(session).conflicts || []).length > 0;
  const post = async (route, body) => {
    try {
      return await fetch(cfg.api + route, {
        method: "POST",
        headers: { Authorization: "Bearer " + cfg.apiKey, "Content-Type": "application/json", "X-Session-Id": session },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(1000),
      });
    } catch { return null; }
  };
  const result = await detectConflicts({
    cwd: input.cwd,
    sessionId: session,
    claims,
    setConflicts: persistConflicts,
    async notify({ other, resource = PAIR_RESOURCE, message }) {
      const response = await post("/coordination/conflict-notice", {
        resource, other_session: other, message: message.slice(0, 500), tool: "cloud-prompt-conflicts", session_id: session,
      });
      if (!response?.ok) return false;
      try { return (await response.json()).notified === true; } catch { return false; }
    },
    async notifySelf({ message }) {
      const response = await post("/coordination/intent", {
        resource: "inbox/" + session, intent: message.slice(0, 500), tool: "cloud-prompt-conflicts",
        session_id: "memro-conflicts", ttl_seconds: 7200,
      });
      return Boolean(response?.ok);
    },
  });
  if ((result.conflicts.length || hadConflicts) && publishStatus) await publishStatus().catch(() => {});
  return result.message || "";
}

/** Hook facade: request a task plan once and report prompt-visible overlaps. */
export async function onPrompt(input, ctx, { cfg, session, publishStatus } = {}) {
  if (input.hook_event_name !== "UserPromptSubmit") return ctx;
  const task = String(input.prompt || "").trim();
  if (!session) return ctx;
  const activeConflicts = readState(session).conflicts || [];
  const advice = activeConflicts.map((item) => `Memro predicts a conflict with ${item.with} (${item.with_branch}) in ${(item.files || []).map((file) => `${file.path}:${file.lines}`).join(", ")}. Work elsewhere or coordinate via memro send; rebase onto their branch after it lands and rerun tests.`);
  const showPlan = Boolean(task && firstPlanPrompt(session, task));
  const claims = await activeClaims(cfg, session);
  const detected = await detectCloudConflictsAtPrompt({ input, cfg, session, claims, publishStatus });
  if (!showPlan) return appendPromptContext(ctx, detected || advice.join("\n"));
  const guidance = planPrompt({ claims, session, repo: repoName(input.cwd || process.cwd()), repoID: planRepoKey("", input.cwd || process.cwd()), paths: pathsMentionedInPrompt(task, input.cwd) });
  return appendPromptContext(ctx, [guidance, detected || advice.join("\n")].filter(Boolean).join("\n\n"));
}

/** PostToolUse signals the local daemon; merge-tree work is debounced there. */
export async function onToolDone(input, ctx) {
  if (input.hook_event_name !== "PostToolUse") return ctx;
  const local = localSettings();
  if (!local.enabled || !local.port || !local.token) return ctx;
  fetch(`http://127.0.0.1:${local.port}${LOCAL_CHANGED}`, {
    method: "POST", headers: { Authorization: `Bearer ${local.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ cwd: input.cwd }), signal: AbortSignal.timeout(300),
  }).catch(() => {});
  return ctx;
}

/** PreToolUse denies git writes into another live agent's active worktree. */
export async function onToolStart(input, { cfg, session, tool = "claude-code" } = {}) {
  const command = shellCommand(input);
  if (!command || !cfg || process.env.MEMRO_ALLOW_OWNED_WORKTREE_GIT_WRITE === "1") return null;
  if (!gitWriteTargets(command, input.cwd).length) return null;
  const claims = await activeClaims(cfg, session || "");
  const owner = ownedWorktreeWrite({ command, cwd: input.cwd, sessionId: session || "", claims });
  if (!owner) return null;
  const permissionDecision = tool === "claude-code" ? "ask" : "deny";
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision,
    permissionDecisionReason: "Memro: this worktree belongs to live agent " + owner.owner
      + (owner.branch ? " (" + owner.branch + ")" : "") + ". Git " + owner.operation
      + " needs the user's approval before another session can change this worktree." } };
}
