// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { execFile, execFileSync, spawn, spawnSync } from "./child.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withReceiptLock } from "./inbox-seen.js";
import { primaryBranch, readState, setConflicts as persistConflicts, worktreePaths, worktreeStatusArgs, writeState } from "./status.js";
import { encodePlan, firstPlanPrompt, promptPlans, planPrompt, planRepoKey } from "./plan.js";
import { appendLog, memroHome } from "./home.js";
import { orcaCli, runOrca, sessionMatches } from "./workspace.js";

const MAX_FILES = 100;
const MAX_RANGES = 20;
const PAIR_RESOURCE = "coordination/conflict-pair";
const DETECT_BUDGET_MS = 1500;
// The detached worker holds no hook, so a slow disk (Windows CI) shouldn't cut its scan short.
const WORKER_BUDGET_MS = 15_000;
const CLOUD_TOOL_SCAN_DEBOUNCE_MS = 60_000;
const CLOUD_SCAN_LOCK_STALE_MS = 30_000;
const EDIT_TOOL_NAMES = new Set(["edit", "write", "multiedit", "notebookedit", "apply_patch", "write_file", "replace", "patch", "strreplace"]);

// Split shell commands only at operators outside quotes. Both the hook's
// destructive-command guard and the worktree ownership guard use this parser.
function shellSegments(command = "") {
  command = String(command).replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, "<<$2$3");
  const parts = []; let start = 0, quote = "", escape = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escape) { escape = false; continue; }
    if (ch === "\\" && quote !== "'") { escape = true; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "&" && command[i + 1] === "&" || ch === "|" && command[i + 1] === "|") {
      parts.push(command.slice(start, i)); i++; start = i + 1;
    } else if (ch === ";" || ch === "|" || ch === "\n") { parts.push(command.slice(start, i)); start = i + 1; }
  }
  parts.push(command.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Git command segments, including shell prefixes and directory changes. */
export function gitCommandSegments(command = "", cwd = process.cwd()) {
  let dir = cwd || process.cwd();
  const found = [];
  for (const part of shellSegments(command)) {
    const words = part.replace(/^\(+\s*/, "").match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) || [];
    const executable = words.map((word) => word.replace(/^(\()*/, "").replace(/[()]+$/, ""));
    let i = 0;
    while (i < executable.length) {
      const word = executable[i];
      if (/^[A-Za-z_][\w]*=/.test(word)) { i++; continue; }
      if (word === "env") { i++; continue; }
      if (word === "sudo") {
        i++;
        while (i < executable.length && executable[i].startsWith("-")) {
          const flag = executable[i++];
          if (["-u", "-g", "-h", "-p", "-C", "-D", "--user", "--group", "--host", "--prompt", "--chdir"].includes(flag)) i++;
        }
        continue;
      }
      if (word === "command") { i++; continue; }
      break;
    }
    const executableName = executable[i];
    if (executableName === "cd" || executableName === "pushd") {
      const target = words[i + 1]?.replace(/^["']|["']$/g, "");
      if (target && target !== "-" && !/[$`*?]/.test(target)) dir = path.resolve(dir, target);
      continue;
    }
    if (executableName && executableName.split(/[\\/]/).at(-1).replace(/\.exe$/i, "").toLowerCase() === "git") found.push({ command: part, cwd: dir, words, gitIndex: i });
  }
  return found;
}

function run(cwd, args, options = {}) {
  const { deadline, timeout = 10_000, ...execOptions } = options;
  const remaining = deadline === undefined ? timeout : Math.min(timeout, deadline - Date.now());
  if (remaining <= 0) throw Object.assign(new Error("conflict scan budget exhausted"), { code: "MEMRO_SCAN_BUDGET" });
  try {
    return execFileSync("git", args, {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      timeout: Math.max(1, remaining), ...execOptions,
    }).trim();
  } catch (error) {
    error.gitOperation = args.slice(0, 3).join(" ");
    throw error;
  }
}

const REPEAT_MS = 10 * 60 * 1000;
const lastLogged = new Map();

/** Log a scan failure once per 10 minutes per kind (numbers ignored); the next line says how many were skipped.
 * The local coordinator repeats the same failure every scan: it once wrote 4.4 million identical lines. */
export function debugFailure(operation, detail = "", now = Date.now()) {
  try {
    const file = path.join(process.env.MEMRO_HOOKS_DIR || path.join(memroHome(), ".memro", "hooks"), "log.jsonl");
    const text = String(detail).slice(0, 180);
    const key = `${file} ${operation} ${text.replace(/\d+/g, "#")}`;
    const seen = lastLogged.get(key);
    if (seen && now - seen.at < REPEAT_MS) { seen.skipped++; return; }
    if (lastLogged.size > 1000) lastLogged.clear();
    lastLogged.set(key, { at: now, skipped: 0 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    appendLog(file, JSON.stringify({ at: new Date(now).toISOString(), component: "conflict-prediction", outcome: "unavailable", operation, detail: text,
      ...(seen?.skipped ? { repeated: seen.skipped } : {}) }) + "\n");
  } catch { /* diagnostics must never block an edit */ }
}

function runAsync(cwd, args, { deadline, timeout = 10_000, ...options } = {}) {
  const remaining = deadline === undefined ? timeout : Math.min(timeout, deadline - Date.now());
  if (remaining <= 0) return Promise.reject(Object.assign(new Error("conflict scan budget exhausted"), { code: "MEMRO_SCAN_BUDGET" }));
  // execFile can report an error before the process and its pipes close.
  // Keep the caller's private index alive until both notifications arrive.
  let closed;
  const result = new Promise((resolve, reject) => {
    const git = execFile("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: Math.max(1, remaining), killSignal: "SIGTERM", maxBuffer: 8 * 1024 * 1024, ...options }, (error, stdout) => {
      if (error) {
        error.gitOperation = args.slice(0, 3).join(" ");
        reject(error);
      } else resolve(args.includes("-z") ? stdout : String(stdout || "").trim());
    });
    closed = new Promise(done => git.once("close", done));
  });
  return result.finally(() => closed);
}

export function gitTop(cwd, deadline) {
  try { return run(cwd, ["rev-parse", "--show-toplevel"], { deadline }); } catch (error) { debugFailure("git-top", error.code || error.message); return ""; }
}

function gitCommon(cwd, deadline) {
  try { return path.resolve(run(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { deadline })); } catch { return ""; }
}

export function branchAt(cwd, deadline) {
  try { return run(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { deadline }); } catch { return ""; }
}

export function checkoutTag(cwd, host = os.hostname(), deadline) {
  const top = gitTop(cwd, deadline);
  return top ? `${top.replace(/\\/g, "/")}@${host}` : "";
}

const statusOf = (claim) => {
  if (claim?.status && typeof claim.status === "object") return claim.status;
  const text = claim?.reason || claim?.intent || "";
  if (typeof text === "object") return text;
  try { return JSON.parse(text) ?? {}; } catch { return {}; }
};

/** A terminal is gone only when its own adapter reports not found. Other CLI
 * errors are ambiguous and must leave the published status untouched. */
export function probeClosedTerminal(workspace, claim = {}, run = execFileSync) {
  if (!workspace?.verified || !workspace.id) return "unknown";
  const session = statusAgent(claim).session;
  const differentSession = (actual) => actual && session && !sessionMatches(actual, session);
  try {
    let raw;
    if (workspace.kind === "herdr") {
      const legacy = String(claim.reason || claim.intent || "");
      const herdrSession = workspace.herdr_session || legacy.match(/\[?herdr\s+(\S+)\s+\S+@/)?.[1] || "default";
      raw = run("herdr", ["--session", herdrSession, "agent", "get", workspace.id], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 1000, maxBuffer: 256 * 1024,
      });
      const response = JSON.parse(raw);
      const agent = response.result?.agent || response.agent || response.result;
      const actual = agent?.agent_session?.value || agent?.agent_session_id || agent?.session_id;
      return differentSession(actual) ? "gone" : actual ? "alive" : "unknown";
    }
    if (workspace.kind === "orca") {
      raw = runOrca(run, orcaCli(), workspace, ["terminal", "show", "--terminal", workspace.id, "--json"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 1000, maxBuffer: 256 * 1024 });
      const response = JSON.parse(raw);
      if (response.ok === false && /not found|no such terminal|unknown terminal/i.test(JSON.stringify(response))) return "gone";
      const terminal = response.result?.terminal;
      const actual = terminal?.agentSessionId || terminal?.agent_session_id || terminal?.sessionId || terminal?.session_id;
      if (differentSession(actual)) return "gone";
      return terminal?.connected === true ? "alive" : "unknown";
    }
    if (workspace.kind === "opencode") {
      raw = run("opencode", ["session", "list", "--format", "json"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 1000, maxBuffer: 256 * 1024,
      });
      const response = JSON.parse(raw);
      const sessions = Array.isArray(response) ? response : response.sessions;
      if (!Array.isArray(sessions) || !session) return "unknown";
      const match = sessions.find((item) => sessionMatches(item.id || item.sessionID || item.session_id, session));
      return match ? "alive" : "gone";
    }
  } catch (error) {
    const detail = `${error?.stderr || ""} ${error?.stdout || ""} ${error?.message || ""}`;
    return /not found|no such (?:agent|terminal)|unknown (?:agent|terminal)|does not exist/i.test(detail) ? "gone" : "unknown";
  }
  return "unknown";
}

const reportedCheckout = status => String(status.checkout || status.checkout_tag || status.worktree_tag || status.worktree || "");

export function statusAgent(claim) {
  const status = statusOf(claim);
  const session = claim?.session_id || status.session_id || "";
  const branch = status.branch || status.branch_name || "";
  const repoID = status.repo_id || claim?.repo_id || "";
  return {
    session,
    checkout: reportedCheckout(status),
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
  for (const invocation of gitCommandSegments(command, cwd)) {
    const { command: segment, cwd: dir, words: rawWords, gitIndex } = invocation;
    const words = rawWords.map(unquote);
    let targetDir = dir;
    let index = gitIndex + 1;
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

// Git records physical paths (on macOS /var is /private/var). A moved
// worktree can be missing several components. Resolve its nearest surviving
// ancestor and keep the missing tail so sibling checkouts remain distinct.
function realDir(dir) {
  let current = dir;
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return current === dir ? real : path.join(real, path.relative(current, dir));
    } catch (err) {
      if (!path.isAbsolute(dir) || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) return dir;
      const parent = path.dirname(current);
      if (parent === current) return dir;
      current = parent;
    }
  }
}
export const normalizedCheckout = (value = "") => {
  const text = String(value);
  const at = text.lastIndexOf("@");
  const dir = at > 0 ? text.slice(0, at) : text;
  const suffix = at > 0 ? text.slice(at).toLowerCase() : "";
  const normalized = (realDir(dir) + suffix).replace(/\\/g, "/").replace(/\/+(?=@|$)/, "");
  const windowsPath = /^[a-z]:\//i.test(normalized);
  return process.platform === "win32" || windowsPath ? normalized.toLowerCase() : normalized;
};

const ENDED = new Set(["finished", "stopped", "crashed"]);
const agentState = (c) => statusOf(c).state || String(c.reason || c.intent || "").match(/^\w+/)?.[0];

/** Sessions whose newest status says they ended. An ended session's status lease
 * outlives it (up to the 2 h TTL), and the active list can hold older copies of a
 * session (a synced one still saying idle, or a finished one from before a resume),
 * so only the newest copy counts; on a tie the session is taken as running. */
export function endedSessions(claims) {
  const newest = new Map();
  for (const c of claims) {
    if (!String(c.resource || "").startsWith("agents/")) continue;
    const session = statusAgent(c).session;
    const at = Date.parse(c.heartbeat_at || "") || 0;
    const state = agentState(c);
    const prev = newest.get(session);
    if (!prev || at > prev.at || (at === prev.at && !ENDED.has(state))) newest.set(session, { at, state });
  }
  return new Set([...newest].filter(([, v]) => ENDED.has(v.state)).map(([session]) => session));
}

// A sync can refresh the heartbeat on an old per-repo copy without the
// agent having visited that checkout again. Prefer the agent's event clock.
// Keep actual live grants even if a newer report names another checkout.
export function supersededCheckouts(claims, now = Date.now()) {
  const latest = new Map(), reports = [];
  for (const claim of claims) {
    if (!String(claim.resource || "").startsWith("agents/")) continue;
    const status = statusOf(claim);
    const session = claim.session_id || status.session_id;
    const checkout = reportedCheckout(status);
    if (!session || !checkout) continue;
    const event = status.event_at_ms;
    const at = Number.isSafeInteger(event) ? event : Date.parse(claim.heartbeat_at) || Date.parse(claim.created_at) || 0;
    const live = !!claim.lease_id && !claim.released_at && Date.parse(claim.expires_at) > now;
    // An imported row without an event time only has a sync timestamp.
    // It cannot displace a direct report by the same session.
    const direct = Number.isSafeInteger(event) || live;
    const report = { claim, session, checkout, at, live, direct };
    reports.push(report);
    const prev = latest.get(session);
    if (!prev || (direct !== prev.direct ? direct : at > prev.at || (at === prev.at && live && !prev.live))) {
      latest.set(session, report);
    }
  }
  const stale = new Set();
  for (const { claim, session, checkout, live } of reports) {
    if (!live && checkout !== latest.get(session).checkout) stale.add(claim);
  }
  return stale;
}

// Worktree ownership and Git overlap warnings must agree on who is editing.
// Resolve moves and session ends before discarding history, so dropping a
// terminal report cannot bring an older working copy back to life.
export function liveGitClaims(claims, now = Date.now()) {
  const stale = supersededCheckouts(claims, now);
  const current = claims.filter(c => !stale.has(c));
  const ended = endedSessions(current);
  return current.filter(c => {
    if (c.released_at || (c.expires_at && !(Date.parse(c.expires_at) > now))) return false;
    if (!String(c.resource || "").startsWith("agents/")) return !ended.has(c.session_id);
    return !ENDED.has(agentState(c)) && !ended.has(c.session_id || statusOf(c).session_id);
  });
}

// Where a file hold was taken: the last "[<checkout>]" tag of its reason, as
// hook.js whereOf reads it (kept here to avoid an import cycle).
const heldIn = (reason = "") => [...(String(reason).match(/( \[[^\]]+\])+$/)?.[0] || "").matchAll(/\[([^\]]+)\]/g)]
  .map((m) => m[1]).find((t) => !/^(herdr|t3|orca) /.test(t) && !/^memro-(branch|files|machine):/.test(t)) || "";

const allowFile = () => path.join(process.env.MEMRO_HOOKS_DIR || path.join(memroHome(), ".memro", "hooks"), "allow-worktree.json");

/** Worktrees a person approved for other sessions' git writes, until each approval expires. */
export function allowedWorktrees(now = Date.now()) {
  try {
    return new Set(Object.entries(JSON.parse(fs.readFileSync(allowFile(), "utf8"))).filter(([, until]) => until > now).map(([checkout]) => checkout));
  } catch {
    return new Set();
  }
}

/** Let other sessions' git writes into the worktree at dir for `minutes` (memro allow). */
export function allowWorktree(dir, minutes = 10, now = Date.now()) {
  const root = gitTop(dir);
  if (!root) throw new Error(`${dir} is not inside a git worktree`);
  const checkout = normalizedCheckout(checkoutTag(root));
  let all = {};
  try { all = JSON.parse(fs.readFileSync(allowFile(), "utf8")); } catch { /* first approval */ }
  for (const [k, until] of Object.entries(all)) if (until <= now) delete all[k];
  all[checkout] = now + minutes * 60_000;
  fs.mkdirSync(path.dirname(allowFile()), { recursive: true });
  fs.writeFileSync(allowFile(), JSON.stringify(all));
  return { root, until: new Date(all[checkout]) };
}

/** Return the live owner of any worktree a git write would mutate. A session
 * whose only trace in a worktree is its reported folder (a dev server or
 * watcher it started there) doesn't keep out the session that holds the files
 * it edited there (#358). */
export function ownedWorktreeWrite({ command, cwd = process.cwd(), sessionId = "", claims = [], approved = false, allowed = new Set() }) {
  if (approved) return null;
  const current = liveGitClaims(claims);
  for (const target of gitWriteTargets(command, cwd)) {
    const root = gitTop(target.cwd);
    if (!root) continue;
    const here = normalizedCheckout(checkoutTag(root));
    if (allowed.has(here)) continue;
    const editors = new Set(current.filter((c) => !String(c.resource || "").startsWith("agents/") && c.session_id
      && heldIn(c.reason) && normalizedCheckout(heldIn(c.reason)) === here).map((c) => c.session_id));
    // The writer holds files here and nobody else does: it is the one editing
    // this worktree, whoever else reports the folder. Holds never add an owner;
    // shared checkouts keep their finer per-file checks.
    if (editors.has(sessionId) && editors.size === 1) continue;
    for (const claim of current) {
      if (!String(claim.resource || "").startsWith("agents/")) continue;
      const agent = statusAgent(claim);
      if (!agent.session || agent.session === sessionId || !agent.checkout) continue;
      if (normalizedCheckout(agent.checkout) === here) {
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

/** The checkout as a commit no branch points to: staged, unstaged and
 * untracked work. It uses a private copy of the index. Git stopped at a
 * timeout leaves its lock behind, and a lock on the real index would block
 * the user's next commit. The copy keeps Git's record of unchanged files, so
 * only changed ones are read. */
export async function snapshotWorktree(cwd, deadline) {
  const [head, headTree, top, source] = (await runAsync(cwd, ["rev-parse", "HEAD", "HEAD^{tree}", "--show-toplevel", "--git-path", "index"], { deadline })).split(/\r?\n/);
  // Removing the parent also fences late writers after a Git timeout.
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `memro-conflict-index-${process.pid}-`));
  const index = path.join(dir, "index");
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    try { fs.copyFileSync(path.resolve(cwd, source), index); }
    catch { await runAsync(top, ["read-tree", head], { env, deadline }); }
    await runAsync(top, ["add", "-A", "--", "."], { env, deadline });
    const tree = await runAsync(top, ["write-tree"], { env, deadline });
    if (tree === headTree) return { ref: head, owned: false };
    const ref = await runAsync(top, ["-c", "user.name=Memro", "-c", "user.email=memro@localhost", "commit-tree", tree, "-p", head, "-m", "Memro conflict snapshot"], { deadline });
    return { ref, owned: true };
  } finally {
    // Windows may briefly retain a handle after close. Retry the entire
    // private directory, including index.lock, and propagate permanent errors.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}

function conflictFiles(cwd, left, right, deadline) {
  const remaining = deadline === undefined ? 20_000 : deadline - Date.now();
  if (remaining <= 0) return { ok: false, files: [], timedOut: true };
  const result = spawnSync("git", ["merge-tree", "--write-tree", "--messages", left, right], {
    cwd, encoding: "utf8", timeout: Math.min(20_000, remaining), windowsHide: true,
  });
  if (result.error || result.status === null) {
    const timedOut = result.error?.code === "ETIMEDOUT" || deadline !== undefined && Date.now() >= deadline;
    if (!timedOut) debugFailure("merge-tree", result.error?.code || result.error?.message || "timeout");
    return { ok: false, files: [], timedOut };
  }
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const files = [...output.matchAll(/^CONFLICT \([^)]*\): Merge conflict in (.+)$/gm)].map((m) => m[1].replace(/\\/g, "/"));
  if (result.status !== 0 && result.status !== 1 && !files.length) debugFailure("merge-tree", `exit ${result.status}`);
  return { ok: result.status === 0, files: [...new Set(files)] };
}

function diffRanges(cwd, base, head, deadline) {
  try {
    return parseDiffRanges(run(cwd, ["diff", "--no-ext-diff", "--no-color", "--unified=0", base, head, "--"], { deadline }));
  } catch { return []; }
}

/** Changed paths for a committed branch, in the same content-free range shape as status v1. */
export function rangesBetween(cwd, base, head) {
  const common = mergeBase(cwd, base, head) || base;
  return diffRanges(cwd, common, head).map(({ path, lines }) => ({ path: `${repoName(cwd)}/${path}`, lines }));
}

function diffFunctions(cwd, base, head, deadline) {
  try {
    return parseDiffRanges(run(cwd, ["diff", "--no-ext-diff", "--no-color", "--function-context", "--unified=0", base, head, "--"], { deadline }))
      .map(({ path, functions }) => ({ path, functions }));
  } catch { return []; }
}

function functionsAtRanges(cwd, refs, files, deadline) {
  const names = new Map();
  for (const file of files) {
    const found = [];
    for (const ref of refs) {
      let source = "";
      try { source = run(cwd, ["show", `${ref}:${file.path}`], { deadline }); } catch { continue; }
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

function mergeBase(cwd, left, right, deadline) {
  try { return run(cwd, ["merge-base", left, right], { deadline }); } catch { return ""; }
}

function formatPaths(files, repo = "") {
  return files.map((file) => ({
    ...file,
    path: repo ? `${repo}/${file.path}`.replace(/\\/g, "/") : file.path,
  }));
}

// merge-tree tells us which files would conflict. A branch can also carry
// changes from main, so attribute only hunks since *its own* fork point.
async function ownDiff(cwd, ref, target, paths, deadline) {
  const base = await runAsync(cwd, ["merge-base", target, ref], { deadline });
  const diff = await runAsync(cwd, ["diff", "--no-ext-diff", "--no-color", "--unified=0", base, ref, "--", ...paths], { deadline });
  return { base, files: parseDiffRanges(diff) };
}

// A side's version of a file that once existed on the target branch has
// already landed there (a squash merge leaves no shared commit), so it is not
// that side's own change. Looks back at most 300 commits per path (#334).
async function landedOnTarget(cwd, ref, target, path, deadline) {
  try {
    const [blob, log] = await Promise.all([
      runAsync(cwd, ["rev-parse", "--verify", "--quiet", `${ref}:${path}`], { deadline }),
      runAsync(cwd, ["log", "--raw", "--no-abbrev", "--format=", "-n", "300", target, "--", path], { deadline }),
    ]);
    return Boolean(blob) && log.split("\n").some((line) => line.split(/\s+/)[3] === blob);
  } catch (error) {
    if (error.code === "MEMRO_SCAN_BUDGET") throw error;
    return false;
  }
}

async function overlapRangesFromDiffsAsync(cwd, left, right, conflicts, deadline) {
  const primary = targetBranch(cwd, deadline);
  if (!primary) return [];
  const targets = await Promise.all([left, right].map(({ ref }) => splitTarget(cwd, ref, primary, deadline)));
  const [a, b] = await Promise.all([left, right].map(({ ref, branch }, i) =>
    ownDiff(cwd, ref, configuredBase(cwd, branch, deadline) || targets[i], conflicts, deadline)));
  const overlaps = rangeOverlaps(a.files, b.files);
  const landed = new Set();
  await Promise.all(conflicts.flatMap((path) => [left, right].map(async ({ ref }, i) => {
    if (await landedOnTarget(cwd, ref, targets[i], path, deadline)) landed.add(path);
  })));
  return conflicts.flatMap((path) => {
    const first = a.files.find((item) => item.path === path);
    const second = b.files.find((item) => item.path === path);
    if (!first || !second || landed.has(path)) return [];
    const overlap = overlaps.find((item) => item.path === path);
    // Git can conflict on adjacent edits. Only trust that fallback when
    // neither side has inherited changes from a newer target.
    if (!overlap && a.base !== b.base) return [];
    return [{ path, lines: overlap?.lines || [...first.lines, ...second.lines].slice(0, MAX_RANGES),
      functions: [...new Set([...first.functions, ...second.functions])] }];
  });
}

function configuredBase(cwd, branch, deadline) {
  if (!branch) return "";
  try { return run(cwd, ["config", "--get", `branch.${branch}.memro.base`], { deadline }); }
  catch { return ""; }
}

function localCheckout(agent, cwd, deadline) {
  if (!agent.checkout) return "";
  const value = agent.checkout.replace(/\\/g, "/");
  const at = value.lastIndexOf("@");
  if (at < 0 || value.slice(at + 1).toLowerCase() !== os.hostname().toLowerCase()) return "";
  const dir = value.slice(0, at);
  if (normalizedCheckout(dir) === normalizedCheckout(cwd)) return cwd;
  // The server repo id is already compared against the caller's claim. Trust
  // the same-machine checkout path and avoid two extra Git startups per pair.
  if (agent.repo_id && fs.existsSync(dir)) return dir;
  const root = gitTop(dir, deadline);
  if (!root) return "";
  if (agent.repo_id) return root; // repo identity was compared before pair prediction.
  const common = gitCommon(dir, deadline);
  return common && common === gitCommon(cwd, deadline) ? root : "";
}

function branchFor(agent, cwd, deadline) {
  return agent.branch || (localCheckout(agent, cwd, deadline) ? branchAt(localCheckout(agent, cwd, deadline), deadline) : "");
}

// The primary worktree is the landing target used by memro land.
// The primary branch, or its origin copy when that is newer: a primary
// checkout left behind would make main's own history look like branch edits.
function targetBranch(cwd, deadline) {
  const local = primaryBranch(run(cwd, ["worktree", "list", "--porcelain"], { deadline }));
  if (!local) return "";
  try {
    const remote = `origin/${local}`;
    run(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}`], { deadline });
    run(cwd, ["merge-base", "--is-ancestor", local, remote], { deadline });
    return remote;
  } catch {
    return local;
  }
}

/** `primary`, or origin's default branch when `ref` split off from that later:
 * an old feature branch left in the primary checkout is not what it was cut from. */
async function splitTarget(cwd, ref, primary, deadline) {
  if (/^(?:origin\/)?(?:main|master)$/.test(primary)) return primary;
  const git = (...args) => runAsync(cwd, args, { deadline }).catch((error) => {
    if (error.code === "MEMRO_SCAN_BUDGET") throw error;
    return "";
  });
  const fallback = await git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD") || "origin/main";
  const [here, there] = await Promise.all([primary, fallback].map((target) => git("merge-base", target, ref)));
  if (!there || here === there) return primary;
  return !here || await git("rev-list", "--topo-order", "--max-count=1", here, there) === there ? fallback : primary;
}

/** A worktree's base went stale in a way that matters (ADR 0047): the branch it
 * lands on moved since this branch split off, and changed files with
 * uncommitted edits in this checkout. Warn once per new tip, even when Git
 * could merge the two changes cleanly. */
export async function staleBaseNotice(cwd, session, { budgetMs = 1500 } = {}) {
  const deadline = Date.now() + budgetMs;
  try {
    const top = await runAsync(cwd, ["rev-parse", "--show-toplevel"], { deadline });
    if (!top) return "";
    const branch = await runAsync(top, ["symbolic-ref", "--quiet", "--short", "HEAD"], { deadline }).catch(() => "");
    const target = (branch && await runAsync(top, ["config", "--get", `branch.${branch}.memro.base`], { deadline }).catch(() => ""))
      || primaryBranch(await runAsync(top, ["worktree", "list", "--porcelain"], { deadline }).catch(() => ""));
    if (!target || target === branch) return "";
    const tip = await runAsync(top, ["rev-parse", target], { deadline });
    const state = readState(session);
    if (state.stale_base_tip === tip) return "";
    const base = await runAsync(top, ["merge-base", "HEAD", target], { deadline });
    if (base === tip) return "";
    const [theirsText, mineText] = await Promise.all([
      runAsync(top, ["diff", "--name-only", "--no-renames", "-z", base, tip, "--"], { deadline }),
      runAsync(top, worktreeStatusArgs, { deadline }),
    ]);
    const theirs = theirsText.split("\0").filter(Boolean);
    const { dirty: mine } = worktreePaths(mineText);
    const both = theirs.filter((f) => mine.has(f));
    if (!both.length) return "";
    writeState(session, { ...readState(session), stale_base_tip: tip });
    const commits = await runAsync(top, ["rev-list", "--count", `${base}..${target}`], { deadline });
    const shown = both.slice(0, 5).join(", ") + (both.length > 5 ? ` and ${both.length - 5} more` : "");
    return `Memro: ${target} moved ${commits} commit${commits === "1" ? "" : "s"} since this branch split off and changed files you're changing too: ${shown}. ` +
      `Rebase now (\`git rebase ${target}\`) and rerun the tests, rather than finding out at landing.`;
  } catch {
    return ""; // advisory: a slow or unusual repo never delays the prompt
  }
}

function pairFileStatus(repo, files) {
  return formatPaths(files, repo);
}

// Keep a canonical identity for the exact paths and conflicting line ranges.
function conflictSignature(files) {
  return JSON.stringify(files.map((file) => [file.path,
    [...new Set(Array.isArray(file.lines) ? file.lines : [file.lines])].sort()])
    .sort(([a], [b]) => a.localeCompare(b)));
}

function makeConflict({ withSession, branch, checkout, files, now, previous }) {
  const normalizedFiles = files.flatMap((file) => file.lines.map((lines) => ({ path: file.path, lines })));
  return {
    with: withSession,
    with_branch: branch || "unknown",
    with_checkout: checkout || "",
    files: normalizedFiles,
    since: previous?.since || new Date(now).toISOString(),
  };
}

function conflictMessage({ other, branch, files }) {
  const details = files.map((file) => `${file.path}:${file.lines.join(",")}${file.functions?.length ? ` (${file.functions.join(", ")})` : ""}`).join(", ");
  // The server copies the same message to both inboxes, with the other
  // session as sender. Only the local version can name a specific peer.
  const peer = other ? ` with ${other}${branch ? ` (${branch})` : ""}` : "";
  return `Memro predicts a real merge conflict${peer} in ${details}. Work on another task first or coordinate with the other agent. After their branch lands, rebase onto it and rerun your tests.`;
}

/** Compare two worktrees with merge-tree, then describe only conflict ranges. */
export async function predictLocalPair({ cwd, first, second, repo = "", deadline, root: knownRoot, firstRoot: knownFirst, secondRoot: knownSecond }) {
  const root = knownRoot || gitTop(cwd, deadline);
  const firstRoot = knownFirst || localCheckout(first, cwd, deadline);
  const secondRoot = knownSecond || localCheckout(second, cwd, deadline);
  if (!root || !firstRoot || !secondRoot) return null;
  // A failed snapshot must not let the worker exit during its sibling's cleanup.
  const snapshots = await Promise.allSettled([snapshotWorktree(firstRoot, deadline), snapshotWorktree(secondRoot, deadline)]);
  for (const snapshot of snapshots) if (snapshot.status === "rejected") throw snapshot.reason;
  const [a, b] = snapshots.map(snapshot => snapshot.value);
  try {
    const merge = conflictFiles(root, a.ref, b.ref, deadline);
    if (!merge.ok && !merge.files.length) return null;
    if (!merge.files.length) return [];
    const files = pairFileStatus(repo, await overlapRangesFromDiffsAsync(root,
      { ref: a.ref, branch: first.branch }, { ref: b.ref, branch: second.branch }, merge.files, deadline));
    return files;
  } finally {
    if (a.owned) try { run(root, ["update-ref", "-d", `refs/memro/conflicts/${a.ref}`]); } catch { /* snapshots are unreachable objects and will be pruned */ }
    if (b.owned) try { run(root, ["update-ref", "-d", `refs/memro/conflicts/${b.ref}`]); } catch { /* snapshots are unreachable objects and will be pruned */ }
  }
}

function repoName(cwd, deadline) {
  try {
    let gitDir = path.join(cwd, ".git");
    if (fs.statSync(gitDir).isFile()) {
      const pointer = fs.readFileSync(gitDir, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1];
      if (pointer) {
        gitDir = path.resolve(cwd, pointer);
        const common = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
        if (common) gitDir = path.resolve(gitDir, common);
      }
    }
    const config = fs.readFileSync(path.join(gitDir, "config"), "utf8");
    const origin = config.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim();
    if (origin) return origin.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).at(-1) || path.basename(cwd);
  } catch { /* use Git's config reader for uncommon layouts */ }
  try {
    const remote = run(cwd, ["remote", "get-url", "origin"], { deadline });
    return remote.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).at(-1) || path.basename(gitTop(cwd, deadline));
  } catch { return path.basename(gitTop(cwd, deadline)); }
}

function findStatusClaim(claims, session) {
  return claims.find((c) => c.session_id === session && String(c.resource || "").startsWith("agents/"));
}

/** Both agents' changed files are known (non-empty, not cut at MAX_FILES) and share no path, so merge-tree can't conflict.
 * shortcut: a rename on one side and an edit of the old path on the other is missed; compare old paths if that shows up. */
export function changedPathsDisjoint(a = [], b = []) {
  if (!a.length || !b.length || a.length >= MAX_FILES || b.length >= MAX_FILES) return false;
  const paths = new Set(a.map((file) => file.path));
  return !b.some((file) => paths.has(file.path));
}

function fileRangesForAgent(agent) {
  // Cross-machine ranges are published in status v1. Re-running the status
  // helper here can spawn many Git processes outside the scan's time budget.
  return agent.changed_files || [];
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
  now = Date.now(),
  repo = "",
  budgetMs = DETECT_BUDGET_MS,
  clock = Date.now,
  predictPair = predictLocalPair,
}) {
  const startedAt = clock();
  const actualDeadline = Date.now() + Math.max(0, budgetMs);
  const scanDeadline = Date.now() + Math.max(0, budgetMs - 150);
  const overBudget = () => clock() - startedAt >= budgetMs - 150 || Date.now() >= scanDeadline;
  const deadline = scanDeadline;
  if (budgetMs <= 0) {
    debugFailure("scan-budget", "skipped conflict scan because its time budget was exhausted");
    return { conflicts: [], message: "" };
  }
  const ownClaim = findStatusClaim(claims, sessionId);
  const own = { ...statusAgent(ownClaim), session: sessionId };
  const root = localCheckout(own, cwd, deadline) || gitTop(cwd, deadline);
  if (!root || !sessionId) return { conflicts: [], message: "" };
  repo ||= repoName(cwd, deadline);
  own.checkout ||= checkoutTag(root, os.hostname(), deadline);
  own.branch ||= branchAt(root, deadline);
  own.repo_id ||= ownClaim?.repo_id || "";
  own.changed_files = own.changed_files.length ? own.changed_files : fileRangesForAgent(own);

  // Ended sessions keep their status lease for hours; comparing against them costs Git work per pair.
  const ended = endedSessions(claims);
  const agentClaims = claims.filter((c) => String(c.resource || "").startsWith("agents/") && c.session_id !== sessionId
    && !ended.has(statusAgent(c).session));
  const conflicts = [];
  let firstMessage = "";
  const notifications = [];
  const previous = readState(sessionId).conflicts || [];
  const checked = new Set();
  let checkedAgents = 0;
  for (const claim of agentClaims) {
    if (overBudget()) {
      debugFailure("scan-budget", `skipped ${agentClaims.length - checkedAgents} remaining live agents`);
      break;
    }
    checkedAgents++;
    const other = statusAgent(claim);
    other.session = claim.session_id;
    if (!other.session || (own.repo_id && other.repo_id && own.repo_id !== other.repo_id)) continue;
    let files;
    try {
      const otherRoot = localCheckout(other, root, deadline);
      const checkoutAt = other.checkout.lastIndexOf("@");
      const checkoutHost = checkoutAt < 0 ? "" : other.checkout.slice(checkoutAt + 1);
      const checkoutPath = checkoutAt < 0 ? "" : other.checkout.slice(0, checkoutAt);
      if (!otherRoot && checkoutAt > 0 && checkoutHost.toLowerCase() === os.hostname().toLowerCase()
          && !fs.existsSync(checkoutPath)) {
        files = [];
      } else if (otherRoot && changedPathsDisjoint(own.changed_files, other.changed_files)) files = [];
      else if (otherRoot) {
        const ownRoot = localCheckout(own, root, deadline);
        files = await predictPair({ cwd: root, first: own, second: other, repo, deadline, root, firstRoot: ownRoot, secondRoot: otherRoot });
        if (!files) continue; // failed snapshot or merge, no evidence the conflict cleared
      } else files = rangeOverlaps(own.changed_files, other.changed_files);
      checked.add(other.session);
    } catch (error) {
      if (error.code === "MEMRO_SCAN_BUDGET" || overBudget()) {
        debugFailure("scan-budget", `skipped ${agentClaims.length - checkedAgents} remaining live agents (${error.code || error.message}; ${error.gitOperation || "merge-tree"})`);
        break;
      }
      debugFailure("agent-merge", error.code || error.message);
      continue;
    }
    if (files.length) {
      const signature = conflictSignature(files);
      const prior = previous.find((item) => item.with === other.session && conflictSignature(item.files) === signature);
      const conflict = makeConflict({ withSession: other.session, branch: other.branch || branchFor(other, root, deadline),
        checkout: other.checkout, files, now, previous: prior });
      conflicts.push(conflict);
      if (!firstMessage) firstMessage = conflictMessage({ other: other.session, branch: conflict.with_branch, files });
      if (!prior) {
        // /conflict-notice already delivers to BOTH sessions and rate-limits
        // by unordered pair + resource. Changed paths or line ranges get a new key.
        const resource = `${PAIR_RESOURCE}/${crypto.createHash("sha256").update(signature).digest("hex").slice(0, 24)}`;
        const message = conflictMessage({ files: files.map(({ path, lines }) => ({ path, lines })) });
        notifications.push(() => notify({ other: other.session, resource, message, files, branch: conflict.with_branch }));
      }
    }
    if (overBudget()) {
      debugFailure("scan-budget", `skipped ${agentClaims.length - checkedAgents} remaining live agents`);
      break;
    }
  }
  for (const send of notifications) {
    const remaining = Math.min(actualDeadline - Date.now(), budgetMs - (clock() - startedAt));
    const delivery = Promise.resolve().then(send).catch(() => false);
    if (remaining <= 0) {
      // Do not lose a found conflict just because scanning exhausted the wait
      // budget. Start delivery and return without holding the hook on it.
      debugFailure("scan-budget", "started conflict inbox delivery without waiting after detection budget");
      continue;
    }
    let timer;
    await Promise.race([delivery, new Promise((resolve) => { timer = setTimeout(() => resolve(false), remaining); })]);
    clearTimeout(timer);
  }
  // A partial scan cannot clear peers it never checked.
  for (const item of previous) {
    if (!checked.has(item.with) && agentClaims.some((c) => c.session_id === item.with)) conflicts.push(item);
  }
  const save = setConflicts || persistConflicts;
  await save(sessionId, conflicts);
  for (const claim of agentClaims) {
    const other = statusAgent(claim);
    if (!checked.has(other.session)) continue;
    const checkoutIsLocal = other.checkout.toLowerCase().endsWith(`@${os.hostname().toLowerCase()}`);
    const localStatusFastPath = Boolean(checkoutIsLocal && other.repo_id && (!own.repo_id || other.repo_id === own.repo_id)
      && fs.existsSync(other.checkout.slice(0, other.checkout.lastIndexOf("@"))));
    if (overBudget() && !localStatusFastPath) {
      debugFailure("scan-budget", "skipped reciprocal status updates after conflict scan budget");
      break;
    }
    const local = localCheckout(other, root, deadline);
    if (!local) continue;
    const others = (readState(other.session).conflicts || []).filter((item) => item.with !== sessionId);
    const reciprocal = conflicts.filter((conflict) => conflict.with === other.session).map((conflict) => ({
      ...conflict, with: sessionId, with_branch: own.branch, with_checkout: own.checkout,
    }));
    await save(other.session, [...others, ...reciprocal]);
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
  let finish;
  const drained = new Promise(resolve => { finish = resolve; });
  const run = async () => {
    if (running || stopped || !latest) return;
    running = true;
    const input = latest;
    latest = null;
    try { await scan(input); } finally {
      running = false;
      if (stopped) finish();
      else if (latest) void run(); // a change that arrived mid-scan shouldn't wait for the next interval
    }
  };
  const changed = (input) => {
    if (stopped) return;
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
    isRunning: () => running,
    // An in-flight Git scan can still write diagnostics into the session home.
    stop() {
      stopped = true;
      if (pending) timers.clearTimeout(pending);
      timers.clearInterval(interval);
      if (!running) finish();
      return drained;
    },
  };
}

/** Keep conflict prediction live while Memro's per-machine coordinator runs. */
export function startConflictMonitor({
  getClaims,
  cloud = null,
  fetchImpl = fetch,
  everyMs = 60_000,
  debounceMs = 250,
  setConflicts,
  probeTerminal = probeClosedTerminal,
  endSession = () => {},
  timers = globalThis,
  budgetMs = DETECT_BUDGET_MS,
}) {
  // Sessions whose status changed since the last scan; none means scan every local agent.
  let changedSessions = new Set();
  let scanAll = true;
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
  let currentSession = "";
  const scan = async () => {
    let claims = [];
    const only = scanAll || !changedSessions.size ? null : changedSessions;
    changedSessions = new Set();
    scanAll = false;
    try { claims = await getClaims() || []; } catch { return; }
    const ended = endedSessions(claims);
    for (const claim of claims.filter((item) => String(item.resource || "").startsWith("agents/"))) {
      const agent = statusAgent(claim);
      const status = statusOf(claim);
      const workspace = status.workspace;
      if (status.machine === os.hostname() && workspace?.verified === true && ["herdr", "orca", "opencode"].includes(workspace.kind)
          && workspace.id && !ended.has(agent.session)) {
        let result = "unknown";
        try { result = await probeTerminal(workspace, claim); } catch { /* unknown adapter failures never end a session */ }
        if (result === "gone") {
          await endSession(agent.session, claim);
          ended.add(agent.session);
          continue;
        }
      }
      if (!agent.session || !agent.checkout || ended.has(agent.session) || (only && !only.has(agent.session))) continue;
      const at = agent.checkout.lastIndexOf("@");
      if (at < 0 || agent.checkout.slice(at + 1).toLowerCase() !== os.hostname().toLowerCase()) continue;
      // The checkout tag already names the worktree's top folder, so no Git call is needed to find it.
      const cwd = fs.existsSync(agent.checkout.slice(0, at)) ? agent.checkout.slice(0, at) : "";
      if (!cwd) continue;
      currentSession = agent.session;
      await detectConflicts({ cwd, sessionId: agent.session, claims, setConflicts, notify, budgetMs });
    }
  };
  const scheduler = createConflictScheduler(scan, { debounceMs, everyMs, timers });
  scheduler.changed({});
  return {
    ...scheduler,
    /** `session` limits the next scan to that agent; without one, every local agent is scanned. */
    changed({ session = "" } = {}) {
      if (session) changedSessions.add(session);
      else scanAll = true;
      scheduler.changed({});
    },
  };
}

export const conflictNoticeResource = PAIR_RESOURCE;

const LOCAL_CHANGED = "/coordination/conflicts/changed";

function localSettings() {
  try { return JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", "local.json"), "utf8")); }
  catch { return {}; }
}

async function activeCoordination(cfg, session, repoID = "") {
  const local = localSettings();
  const localUrl = local.enabled && local.port && local.token ? `http://127.0.0.1:${local.port}` : "";
  const deadline = Date.now() + 300;
  for (const base of [localUrl, cfg?.api].filter(Boolean)) {
    const token = base === localUrl ? local.token : cfg?.apiKey;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const response = await fetch(`${base}/coordination/active${repoID ? "?repo_id=" + encodeURIComponent(repoID) : ""}`, {
        headers: { Authorization: `Bearer ${token}`, "X-Session-Id": session },
        signal: AbortSignal.timeout(remaining),
      });
      if (response.ok) return await response.json();
    } catch { /* coordination is advisory when offline */ }
  }
  return { claims: [], intents: [] };
}

const activeClaims = async (cfg, session) => (await activeCoordination(cfg, session)).claims || [];

function appendPromptContext(ctx, text) {
  if (!text) return ctx;
  const result = ctx || { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "" } };
  const output = result.hookSpecificOutput || (result.hookSpecificOutput = { hookEventName: "UserPromptSubmit", additionalContext: "" });
  output.additionalContext = [output.additionalContext, text].filter(Boolean).join("\n\n");
  return result;
}

async function detectCloudConflicts({ input, cfg, session, claims, publishStatus, budgetMs }) {
  if (localSettings().enabled || !cfg?.api || !input.cwd) return "";
  const state = readState(session);
  const hadConflicts = (state.conflicts || []).length > 0;
  const prefs = localSettings();
  if (prefs.share_intents !== false && state.changed_files_cwd === path.resolve(input.cwd)) {
    claims = claims.map((claim) => claim.session_id === session
      ? { ...claim, status: { ...statusAgent(claim), changed_files: state.changed_files || [] } }
      : claim);
  }
  const result = await detectConflicts({
    cwd: input.cwd,
    sessionId: session,
    claims,
    budgetMs,
    setConflicts: persistConflicts,
    async notify({ other, resource = PAIR_RESOURCE, message }) {
      const body = {
        resource, other_session: other, message: message.slice(0, 500), tool: "cloud-prompt-conflicts", session_id: session,
      };
      let failure = "no response";
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const response = await fetch(cfg.api + "/coordination/conflict-notice", {
            method: "POST",
            headers: { Authorization: "Bearer " + cfg.apiKey, "Content-Type": "application/json", "X-Session-Id": session },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(1000),
          });
          if (response.ok) {
            try {
              if ((await response.json()).notified === true) return true;
              failure = "server did not confirm notification";
            } catch (error) { failure = `invalid notification response: ${error.message}`; }
          } else failure = `HTTP ${response.status}`;
        } catch (error) { failure = error?.message || String(error); }
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
      debugFailure("conflict-notice-delivery", `failed after 3 attempts: ${failure}`);
      return false;
    },
  });
  if ((result.conflicts.length || hadConflicts) && publishStatus) await publishStatus().catch(() => {});
  return result.message || "";
}

const sessionKey = (session) => String(session || "unknown").replace(/[^\w-]/g, "_");
// Status writers may finish out of order. Keep delivery receipts separate
// so publishing an older status snapshot cannot undo a delivered warning.
export const adviceFile = (session) => path.join(memroHome(), ".memro", "hooks", `conflict-seen-${sessionKey(session)}.json`);
const cloudScanLock = (session) => path.join(memroHome(), ".memro", "hooks", `conflict-scan-${sessionKey(session)}.lock`);

// Older workers also posted a second copy from "memro-conflicts".
const PREDICTION = /^Memro predicts a (?:real merge )?conflict(?: with (\S+)(?: \([^)]*\))?)? in (.+?)(?:\. Work |$)/i;
export function isPrediction(message) {
  return !message.from_person && message.session_id !== "user" &&
    (message.session_id === "memro-conflicts" || PREDICTION.test(message.intent));
}

// Combine live state and inbox echoes across tool calls and prompts. Prefer current ranges
// over older copies, including those still in transit from another machine.
export function conflictAdvice(session, notices, acknowledge) {
  const state = readState(session);
  const pending = new Map();
  for (const item of state.conflicts || []) {
    if (item.with.startsWith("target:")) continue;
    const details = item.files.map((file) => `${file.path}:${file.lines}`).join(", ");
    pending.set(item.with, { signature: conflictSignature(item.files), details, branch: item.with_branch });
  }
  for (const message of notices) {
    const match = PREDICTION.exec(message.intent);
    if (!match) continue;
    const peer = message.session_id === "memro-conflicts" ? match[1] : message.session_id;
    if (!peer || peer === session || pending.has(peer) || !/^[\w.@-]+(?::[\w.@-]+)*$/.test(peer)) continue;
    // The message is another agent's text: only well-formed file:lines pairs are
    // repeated, so nothing else can pass as Memro's own advice.
    const files = match[2].split(/, (?=[^,]+:\d)/).flatMap((part) => {
      const parsed = part.match(/^([\w./@+-]{1,300}):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/);
      return parsed ? [{ path: parsed[1], lines: parsed[2].split(",") }] : [];
    });
    if (!files.length) continue;
    const details = files.map((f) => `${f.path}:${f.lines.join(",")}`).join(", ");
    pending.set(peer, { signature: conflictSignature(files), details });
  }
  if (!pending.size) return "";
  // One writer owns the whole read/modify/rename. A competing hook can
  // retry on the next event without waiting or consuming an inbox notice.
  const file = adviceFile(session);
  return withReceiptLock(file, () => {
    const tmp = file + "." + crypto.randomUUID();
    try {
      let seen;
      try { seen = new Map(JSON.parse(fs.readFileSync(file, "utf8"))); }
      catch { seen = new Map(state.conflict_advice_seen || []); } // migrate old hooks
      const notes = [];
      for (const [peer, { signature, details, branch }] of pending) {
        if (seen.get(peer) === signature) continue;
        seen.delete(peer);
        seen.set(peer, signature);
        notes.push(`Memro predicts a conflict with ${peer}${branch ? ` (${branch})` : ""} in ${details}. Coordinate via memro send if needed and rerun tests after rebasing.`);
      }
      if (notes.length) {
        fs.writeFileSync(tmp, JSON.stringify([...seen].slice(-200)), { mode: 0o600 });
        fs.renameSync(tmp, file);
      }
      if (notices.length) {
        try { acknowledge?.(); } catch { /* receipt still suppresses repeats */ }
      }
      return notes.join("\n");
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
      return "";
    }
  }, "");
}

/** Start a detached cloud detector and return without waiting for Git or network I/O. */
export function startCloudConflictScan({ input, cfg, session, tool = "claude-code", state: cachedState, spawnImpl = spawn } = {}) {
  if (!cfg?.api || !session || !input?.cwd || localSettings().enabled || process.env.MEMRO_DISABLE_CONFLICT_SCAN === "1") return false;
  const state = cachedState || readState(session);
  const now = Date.now();
  if (now - Number(state.conflict_tool_scan_at || 0) < CLOUD_TOOL_SCAN_DEBOUNCE_MS) return false;
  const lockFile = cloudScanLock(session);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  let fd;
  try { fd = fs.openSync(lockFile, "wx", 0o600); }
  catch (error) {
    if (error.code !== "EEXIST") return false;
    try {
      if (now - fs.statSync(lockFile).mtimeMs <= CLOUD_SCAN_LOCK_STALE_MS) return false;
      fs.rmSync(lockFile, { force: true });
      fd = fs.openSync(lockFile, "wx", 0o600);
    } catch { return false; }
  }
  fs.writeFileSync(fd, JSON.stringify({ session, started_at: now, pid: process.pid }));
  fs.closeSync(fd);
  writeState(session, { ...state, conflict_tool_scan_at: now });

  const directory = path.dirname(fileURLToPath(import.meta.url));
  const sourceHook = path.join(directory, "hook.js");
  const hookScript = fs.existsSync(sourceHook) ? sourceHook : path.join(directory, "memro-hook.mjs");
  try {
    const child = spawnImpl(process.execPath, [hookScript, "--memro-conflict-worker", path.resolve(input.cwd), session, tool, lockFile], {
      cwd: input.cwd, detached: true, stdio: "ignore", windowsHide: true,
    });
    child.once("error", (error) => {
      debugFailure("conflict-worker-spawn", error?.message || String(error));
      fs.rmSync(lockFile, { force: true });
      const current = readState(session);
      if (Number(current.conflict_tool_scan_at || 0) === now) writeState(session, { ...current, conflict_tool_scan_at: 0 });
    });
    child.unref();
    return true;
  } catch (error) {
    debugFailure("conflict-worker-spawn", error?.message || String(error));
    fs.rmSync(lockFile, { force: true });
    const current = readState(session);
    if (Number(current.conflict_tool_scan_at || 0) === now) writeState(session, { ...current, conflict_tool_scan_at: 0 });
    return false;
  }
}

/** Detached worker entry point. It owns detection, cloud notices and status refresh. */
export async function runCloudConflictWorker({ cwd, session, cfg } = {}) {
  if (!cfg?.api || !cwd || !session || localSettings().enabled) return { conflicts: [], message: "" };
  const claims = await activeClaims(cfg, session);
  return detectCloudConflicts({ input: { cwd }, cfg, session, claims, budgetMs: WORKER_BUDGET_MS });
}

/** Hook facade: request a task plan once and report prompt-visible overlaps. */
export async function onPrompt(input, ctx, { cfg, session, claims: suppliedClaims, notices = [], acknowledge, deliverySignal, showHint, staleBaseText, tool = "claude-code", scheduleScan = startCloudConflictScan, publishPlan = publishInferredPlan } = {}) {
  if (input.hook_event_name !== "UserPromptSubmit") return ctx;
  const task = String(input.prompt || "").trim();
  if (!session) return ctx;
  // `plan` needs an account, so without one the note would only send the agent into an error.
  const showPlan = Boolean(cfg && task && firstPlanPrompt(session, task));
  const state = readState(session);
  try { scheduleScan({ input, cfg, session, tool, state }); } catch { /* advisory detector failures do not delay the prompt */ }
  const stale = staleBaseText ?? await staleBaseNotice(input.cwd || process.cwd(), session);
  const plans = showPlan ? await promptPlans(task, input.cwd) : [];
  const guidance = await Promise.all(plans.map(async ({ cwd, label, paths }) => {
    const repoID = planRepoKey("", cwd);
    // The hook's active snapshot covers its starting repo. A child project
    // may have a different access scope and needs its own snapshot.
    const snapshot = label && !repoID.startsWith("local")
      ? activeCoordination(cfg, session, repoID) : null;
    let inferred = false;
    try { inferred = await publishPlan({ cfg, session, repoID, paths, cwd }); } catch { /* advisory */ }
    const claims = snapshot ? (await snapshot).claims || [] : suppliedClaims || [];
    const note = planPrompt({ claims, session, repo: repoName(cwd), repoID, paths, inferred, showHint });
    return label && note ? `[${label}] ${note}` : note;
  }));
  // Plan lookups can also outlive the prompt. Commit delivery only after
  // all async work is complete and the client is still waiting.
  if (deliverySignal?.aborted) return ctx;
  const advice = [conflictAdvice(session, notices, acknowledge), stale].filter(Boolean).join("\n");
  return appendPromptContext(ctx, [...guidance, advice].filter(Boolean).join("\n\n"));
}

function isEditOrShellTool(name = "") {
  const value = String(name).toLowerCase();
  return EDIT_TOOL_NAMES.has(value) || SHELL_TOOL_NAMES.has(value);
}

/** PostToolUse signals local detection, or runs a throttled cloud-only scan. */
export async function onToolDone(input, ctx, { cfg, session, tool = "claude-code", scheduleScan = startCloudConflictScan } = {}) {
  // Reads and searches change nothing; PostToolUse now runs for every tool.
  if (input.hook_event_name !== "PostToolUse" || !isEditOrShellTool(input.tool_name)) return ctx;
  const local = localSettings();
  if (local.enabled && local.port && local.token) {
    fetch(`http://127.0.0.1:${local.port}${LOCAL_CHANGED}`, {
      method: "POST", headers: { Authorization: `Bearer ${local.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: input.cwd, session_id: session }), signal: AbortSignal.timeout(300),
    }).catch(() => {});
    return ctx;
  }
  if (!cfg?.api || !session || !input.cwd) return ctx;
  const state = readState(session);
  try { scheduleScan({ input, cfg, session, tool, state }); } catch { /* advisory detector failures do not delay an edit */ }
  return ctx;
}

/** PreToolUse denies git writes into another live agent's active worktree. */
export async function onToolStart(input, { cfg, session, tool = "claude-code" } = {}) {
  const command = shellCommand(input);
  if (!cfg || !session) return null;
  if (command && gitWriteTargets(command, input.cwd).length && process.env.MEMRO_ALLOW_OWNED_WORKTREE_GIT_WRITE !== "1") {
    const claims = await activeClaims(cfg, session);
    const owner = ownedWorktreeWrite({ command, cwd: input.cwd, sessionId: session, claims, allowed: allowedWorktrees() });
    if (owner) {
      const permissionDecision = tool === "claude-code" ? "ask" : "deny";
      const root = gitTop(input.cwd) || input.cwd;
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision,
        permissionDecisionReason: "Memro: this worktree belongs to live agent " + owner.owner
          + (owner.branch ? " (" + owner.branch + ")" : "") + ". Git " + owner.operation
          + " needs the user's approval before another session can change this worktree."
          + (permissionDecision === "deny" ? " Ask the user; to approve, they run: npx memro-cli allow \"" + root + "\" (allows it for 10 minutes), then retry." : "") } };
    }
  }
  return null;
}

/** Publish the paths a task names as the agent's plan, marked inferred (ADR 0047),
 * on the agent's own plan resource; the local coordinator first, then the cloud.
 * Returns whether it was recorded. Never slows the prompt by more than ~0.5 s. */
export async function publishInferredPlan({ cfg, session, repoID, paths, cwd }) {
  const key = crypto.createHash("sha256").update(`${repoID}\0${session}\0${cwd}`).digest("hex").slice(0, 24);
  const [branch, top] = await Promise.all([
    runAsync(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { timeout: 500 }).catch(() => ""),
    runAsync(cwd, ["rev-parse", "--show-toplevel"], { timeout: 500 }).catch(() => ""),
  ]);
  const checkout = top ? `${top.replace(/\\/g, "/")}@${os.hostname()}` : "";
  const body = JSON.stringify({ resource: `plans/${repoID}/${key}`, session_id: session,
    ...(!repoID.startsWith("local") && { repo_id: repoID }), ttl_seconds: 7200,
    intent: encodePlan({ paths, branch, checkout, inferred: true }) });
  const local = localSettings();
  const targets = [
    local.enabled && local.port && local.token ? [`http://127.0.0.1:${local.port}`, local.token] : null,
    cfg?.api && cfg?.apiKey ? [cfg.api, cfg.apiKey] : null,
  ].filter(Boolean);
  for (const [base, token] of targets) {
    try {
      const response = await fetch(`${base}/coordination/claim`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Session-Id": session },
        body, signal: AbortSignal.timeout(500),
      });
      if (response.ok) return (await response.json()).granted !== false;
    } catch { /* try the next */ }
  }
  return false;
}
