// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Per-session, local-only status state shared by the hook and the parallel
// conflict detector. Only the small, sanitized v1 status object is published.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "./child.js";
import { createHash } from "node:crypto";
import { memroHome } from "./home.js";

// Untracked files can be anything a tool or repository put there: count lines only
// in regular files (not links, pipes or devices), reading at most 1 MB.
const MAX_UNTRACKED_BYTES = 1 << 20;
function untrackedLines(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return 0;
    if (st.size > MAX_UNTRACKED_BYTES) return 1; // still reported as changed, just not read
    return fs.readFileSync(file, "utf8").split(/\r?\n/).length;
  } catch { return 0; }
}

export const stateFile = (session) => path.join(process.env.MEMRO_HOOKS_DIR || path.join(memroHome(), ".memro", "hooks"), `state-${String(session).replace(/[^\w-]/g, "_")}.json`);

// A terminal can finish a turn while its Memro session is still live.
// A finished session, in contrast, remains terminal and must never be woken.
export const idleTurn = state => ["idle", "done", "finished"].includes(state);
export const idleSession = state => state === "idle" || state === "done";

export function currentStatus(status) {
  if (!status || typeof status !== "object") return status;
  let state = status.state;
  if (state === "done") state = "idle";
  if (["waiting_for_you", "waiting"].includes(state) &&
      Date.parse(status.now_at) > Date.parse(status.state_since)) state = "working";
  if (state === status.state && !(["working","idle"].includes(state) &&
      status.waiting_reason && status.waiting_reason !== "conflict")) return status;
  const { request_id, action_digest, approval, ...rest } = status;
  return { ...rest, state, waiting_reason: state === "working" && status.waiting_reason === "conflict" ? "conflict" : null };
}

// Compare only stamps from the same session and machine. Older clients have
// no stamp and keep their existing arrival-order semantics.
export function staleStatus(current, incoming) {
  if (!Number.isSafeInteger(current?.event_at_ms) || !Number.isSafeInteger(incoming?.event_at_ms)
      || current.machine && incoming.machine && current.machine !== incoming.machine) return false;
  if (incoming.event_at_ms !== current.event_at_ms) return incoming.event_at_ms < current.event_at_ms;
  return incoming.state === "working" && ["idle", "done", "finished", "stopped", "crashed"].includes(current.state);
}

export function readState(session) {
  try { return JSON.parse(fs.readFileSync(stateFile(session), "utf8")); }
  catch { return { state: "", at: 0, conflicts: [] }; }
}

export function writeState(session, state) {
  try {
    const file = stateFile(session);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  } catch { /* status refreshes on the next tool event */ }
}

const short = (value, max) => redact(value).replace(/\s+/g, " ").trim().slice(0, max);
function redact(value = "") {
  return String(value)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, "$1[redacted]")
    .replace(/\b(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}

// Commands can arrive in bursts. Publish the first concrete step, then
// sample ordinary activity. Lifecycle changes and new results bypass the timer.
const ACTIVITY_INTERVAL_MS = 10_000;
export function shouldRefreshStatus(last, { now, task, test }, time = Date.now()) {
  const elapsed = time - Number(last.at || 0);
  if (!last.status || last.state !== "working" || elapsed < 0 || elapsed >= ACTIVITY_INTERVAL_MS) return true;
  if (task && task !== last.task) return true;
  if (test?.command && (test.command !== last.test?.command || test.ok !== last.test?.ok)) return true;
  if (!now || now === last.now || !/^(Running|Editing) /.test(now)) return false;
  return !last.now || last.now === "Running " + last.test?.command;
}

/** Merge a detected conflict pair into the next status lease update. */
export function setConflicts(sessionId, conflicts = []) {
  const current = readState(sessionId);
  const safe = (Array.isArray(conflicts) ? conflicts : []).slice(0, 20).map((c) => ({
    with: short(c?.with, 120),
    with_branch: short(c?.with_branch, 120),
    with_checkout: short(c?.with_checkout, 180),
    files: (Array.isArray(c?.files) ? c.files : []).slice(0, 20).map((f) => ({
      path: short(f?.path, 240),
      lines: short(f?.lines, 40),
    })).filter((f) => f.path),
    since: short(c?.since, 40) || new Date().toISOString(),
  })).filter((c) => c.with && c.files.length);
  writeState(sessionId, {
    ...current,
    conflicts: safe,
    waiting_reason: current.state === "waiting_for_you" ? current.waiting_reason
      : safe.length ? "conflict" : (current.waiting_reason === "conflict" ? null : current.waiting_reason),
  });
}

// memro land targets the primary checkout. A feature branch's upstream
// often points to its own pushed commits, which are still part of its work.
export function primaryBranch(worktrees) {
  return worktrees.split(/\r?\n\r?\n/)[0].match(/^branch refs\/heads\/(.+)$/m)?.[1] || "";
}

function targets(branch, configured, worktrees, originHead, upstream) {
  const primary = primaryBranch(worktrees);
  // A worktree created from origin's default branch can have an unrelated,
  // older feature branch in the primary checkout. Trust that tracked base,
  // but never prefer a feature branch's own published tip.
  const defaultRef = originHead.trim() || "origin/main";
  const tracksDefault = upstream.trim() === defaultRef && defaultRef !== "origin/" + branch;
  const refs = (...list) => [...new Set(list.filter(Boolean))];
  return {
    certain: refs(configured.trim(), tracksDefault && defaultRef),
    // `git push -u` replaces the tracked base with the branch's own copy, so
    // which of these it was cut from has to be worked out.
    likely: refs(primary !== branch && primary, defaultRef, "origin/main", branch !== "main" && "main"),
    fallback: refs("main", upstream.trim()),
  };
}

/** The first certain base, else the likely one this branch split off from last:
 * an old branch left in the primary checkout would make everything merged
 * since look like this branch's work. `bases` are the merge bases by ref. */
function pickBase({ certain, likely, fallback }, bases) {
  const found = (refs) => refs.map((ref) => bases.get(ref)).filter(Boolean);
  const sure = found(certain)[0];
  if (sure) return [sure];
  const close = [...new Set(found(likely))];
  return close.length ? close : found(fallback).slice(0, 1);
}
// Every merge base is an ancestor of HEAD: children come first, so the newest split is on top.
const NEWEST = ["rev-list", "--topo-order", "--max-count=1"];

/** Return only repo-relative paths and changed line ranges, never diff content. */
export function changedRanges(cwd) {
  let dir = path.resolve(cwd || process.cwd());
  while (path.dirname(dir) !== dir && !fs.existsSync(path.join(dir, ".git"))) dir = path.dirname(dir);
  if (!fs.existsSync(path.join(dir, ".git"))) return [];
  const git = (...args) => {
    try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000, maxBuffer: 2 * 1024 * 1024 }); }
    catch { return ""; }
  };
  const top = git("rev-parse", "--show-toplevel").trim();
  if (!top) return [];
  const branch = git("branch", "--show-current").trim();
  const configured = branch ? git("config", `branch.${branch}.memro.base`).trim() : "";
  const candidates = targets(branch, configured, git("worktree", "list", "--porcelain"),
    git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"),
    git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"));
  const bases = new Map(Object.values(candidates).flat().map((ref) => [ref, git("merge-base", ref, "HEAD").trim()]));
  const picked = pickBase(candidates, bases);
  const mergeBase = picked.length > 1 ? git(...NEWEST, ...picked).trim() || picked[0] : picked[0];
  if (!mergeBase) return [];
  const remote = git("remote", "get-url", "origin").trim();
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir").trim();
  const repo = remote.replace(/\.git$/, "").split(/[/:]/).pop() || path.basename(common ? path.dirname(common) : top);
  const diff = git("diff", "--no-ext-diff", "--unified=0", "--find-renames", mergeBase, "--");
  const out = [];
  let current = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      if (current && current.lines.length) out.push(current);
      const rel = line.slice(6).replace(/\t$/, "").replaceAll("\\", "/");
      current = rel === "/dev/null" ? null : { path: `${repo}/${rel}`, lines: [] };
    } else if (current && line.startsWith("@@ ")) {
      const m = line.match(/\+(\d+)(?:,(\d+))?/);
      if (!m) continue;
      const start = Number(m[1]);
      const count = Number(m[2] ?? 1);
      const lo = count ? start : Math.max(1, start - 1);
      const hi = count ? start + count - 1 : lo;
      const range = `${lo}-${hi}`;
      if (!current.lines.includes(range)) current.lines.push(range);
    }
  }
  if (current && current.lines.length) out.push(current);

  // Untracked files have no diff yet. Record only their names and line spans.
  const tracked = new Set(out.map((f) => f.path.slice(repo.length + 1)));
  for (const rel of git("-C", top, "ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean)) {
    if (out.length >= 100) break;
    const clean = rel.replaceAll("\\", "/");
    if (tracked.has(clean)) continue;
    const count = untrackedLines(path.join(top, rel));
    if (!count) continue;
    out.push({ path: `${repo}/${clean}`, lines: [`1-${Math.max(1, count)}`] });
  }
  return out.slice(0, 100).map((f) => ({ path: short(f.path, 240), lines: f.lines.slice(0, 20) }));
}

// One NUL-delimited record per path, including both sides of a rename.
// Avoid refreshing the index on disk from an advisory background probe.
export const worktreeStatusArgs = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"];
export function worktreePaths(raw) {
  const dirty = new Set(), untracked = [];
  for (const row of raw.split("\0")) {
    if (!row) continue;
    const file = row.slice(3);
    dirty.add(file);
    if (row.startsWith("?? ")) untracked.push(file);
  }
  return { dirty, untracked };
}

const changedRangesInFlight = new Map();
/** Parallel Git variant for hooks. It keeps a status refresh from serially
 * waiting on each independent Git probe on Windows and shares one local-only
 * content-free snapshot across windows in the same checkout. */
export async function changedRangesAsync(cwd) {
  return (await changedSnapshotAsync(cwd)).files;
}

// Preserve the selected merge base for background analyses. The hook starts
// its HEAD probe in parallel with the file probes, so this adds no Git calls.
export async function changedSnapshotAsync(cwd, head = "HEAD", force = false) {
  const root = path.resolve(cwd || process.cwd());
  const cacheSession = `git-cache:${createHash("sha256").update(root).digest("hex").slice(0, 24)}`;
  const cached = readState(cacheSession);
  if (!force && cached.git_cache_cwd === root && Array.isArray(cached.git_cache_committed) && Date.now() - Number(cached.git_cache_at || 0) < 30_000 &&
      cached.git_cache_head === await head) {
    return { files: cached.git_cache_files || [], committed: cached.git_cache_committed, mergeBase: cached.git_cache_base || "" };
  }
  if (!force && changedRangesInFlight.has(root)) {
    const running = await changedRangesInFlight.get(root);
    if (running.head === await head) return running;
  }
  const task = computeChangedRangesAsync(root, head).then(async ({ files, committed = [], mergeBase, error }) => {
    const revision = await head;
    if (error) return { files, mergeBase, head: revision, error }; // not cached: the next status retries
    writeState(cacheSession, { git_cache_cwd: root, git_cache_at: Date.now(), git_cache_files: files, git_cache_committed: committed,
      git_cache_base: mergeBase, git_cache_head: revision });
    return { files, committed, mergeBase, head: revision };
  }).finally(() => { if (changedRangesInFlight.get(root) === task) changedRangesInFlight.delete(root); });
  changedRangesInFlight.set(root, task);
  return task;
}

async function computeChangedRangesAsync(root, head) {
  const empty = { files: [], mergeBase: "" };
  let dir = root;
  while (path.dirname(dir) !== dir && !fs.existsSync(path.join(dir, ".git"))) dir = path.dirname(dir);
  if (!fs.existsSync(path.join(dir, ".git"))) return empty;
  let failure = "";
  const git = (...args) => new Promise((resolve) => execFile("git", args, {
    cwd: root, encoding: "utf8", timeout: 1000, maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  }, (error, stdout, stderr) => {
    const required = (args[0] === "rev-parse" && args[1] === "--show-toplevel") ||
      args[0] === "diff" || args[3] === "status";
    if (error && !failure && required) {
      failure = error.killed ? "git timed out" : String(stderr || error.message).split("\n").find((l) => l.trim())?.trim().slice(0, 200) || "git failed";
    }
    resolve(stdout || "");
  }));
  const [topRaw, branchRaw, remoteRaw, commonRaw] = await Promise.all([
    git("rev-parse", "--show-toplevel"), git("branch", "--show-current"), git("remote", "get-url", "origin"),
    git("rev-parse", "--path-format=absolute", "--git-common-dir"),
  ]);
  const top = topRaw.trim();
  // A checkout git refuses (e.g. "dubious ownership" under another user) is unknown, not clean (#491).
  if (!top) return failure ? { ...empty, error: failure } : empty;
  const branch = branchRaw.trim();
  const [configuredRaw, upstreamRaw, originHeadRaw, worktrees] = await Promise.all([
    branch ? git("config", `branch.${branch}.memro.base`) : "",
    git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"),
    git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"),
    git("worktree", "list", "--porcelain"),
  ]);
  const candidates = targets(branch, configuredRaw, worktrees, originHeadRaw, upstreamRaw);
  const revision = await head || "HEAD";
  const refs = [...new Set(Object.values(candidates).flat())];
  const found = await Promise.all(refs.map((ref) => git("merge-base", ref, revision)));
  const picked = pickBase(candidates, new Map(refs.map((ref, i) => [ref, found[i].trim()])));
  const mergeBase = picked.length > 1 ? (await git(...NEWEST, ...picked)).trim() || picked[0] : picked[0];
  if (!mergeBase) return empty;
  const [diff, rawStatus] = await Promise.all([
    git("diff", "--no-ext-diff", "--unified=0", "--find-renames", mergeBase, "--"),
    git("-C", top, ...worktreeStatusArgs),
  ]);
  if (failure) return { ...empty, error: failure };
  const remote = remoteRaw.trim();
  // Without a remote, the main checkout's folder, as file claims name it (hook.js locate).
  const common = commonRaw.trim();
  const repo = remote.replace(/\.git$/, "").split(/[/:]/).pop() || path.basename(common ? path.dirname(common) : top);
  const out = [];
  let current = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      if (current && current.lines.length) out.push(current);
      const rel = line.slice(6).replace(/\t$/, "").replaceAll("\\", "/");
      current = rel === "/dev/null" ? null : { path: `${repo}/${rel}`, lines: [] };
    } else if (current && line.startsWith("@@ ")) {
      const m = line.match(/\+(\d+)(?:,(\d+))?/);
      if (!m) continue;
      const start = Number(m[1]);
      const count = Number(m[2] ?? 1);
      const lo = count ? start : Math.max(1, start - 1);
      const hi = count ? start + count - 1 : lo;
      const range = `${lo}-${hi}`;
      if (!current.lines.includes(range)) current.lines.push(range);
    }
  }
  if (current && current.lines.length) out.push(current);
  const tracked = new Set(out.map((f) => f.path.slice(repo.length + 1)));
  const { dirty, untracked } = worktreePaths(rawStatus);
  for (const rel of untracked) {
    if (out.length >= 100) break;
    const clean = rel.replaceAll("\\", "/");
    if (tracked.has(clean)) continue;
    const count = untrackedLines(path.join(top, rel));
    if (!count) continue;
    out.push({ path: `${repo}/${clean}`, lines: [`1-${Math.max(1, count)}`] });
  }
  // Keep branch ranges for merge prediction. Only the dirty subset is live work.
  const bounded = out.slice(0, 100);
  const committed = bounded.filter(f => !dirty.has(f.path.slice(repo.length + 1))).map(f => short(f.path, 240));
  return { mergeBase, committed, files: bounded.map((f) => ({ path: short(f.path, 240), lines: f.lines.slice(0, 20) })) };
}
