// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "./child.js";
import { readState, writeState } from "./status.js";
import { memroHome } from "./home.js";

const sessionPart = (value = "") => String(value).split(":").at(-1).toLowerCase();
const herdrCache = new Map();
// UUIDv7 and OpenCode's sortable IDs start with a timestamp. Workspace
// integrations see the full ID, while the inbox uses this short name.
export function shortSessionId(id, tool) {
  const sortable = /^[a-f\d]{8}-[a-f\d]{4}-7[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(id)
    || (tool === "opencode" && /^ses_[a-z\d]{16,}$/i.test(id));
  return sortable ? createHash("sha256").update(id).digest("hex").slice(0, 12) : id.replace(/^ses_/, "").slice(0, 8);
}

export function sessionMatches(known, expected) {
  const a = sessionPart(known), b = sessionPart(expected);
  if (!a || !b) return false;
  if (a === b) return true;
  const raw = String(known).split(":").at(-1);
  const short = shortSessionId(raw, String(expected).split(":")[0]);
  return short.length === 12 ? short === b : a.split("-")[0] === b;
}

// Linux's plain orca is a screen reader. The Mac app may not be on PATH.
export function orcaCli(has) {
  const found = has || ((name) => (process.env.PATH || "").split(path.delimiter)
    .some((dir) => dir && fs.existsSync(path.join(dir, name))));
  if (process.platform === "win32" && found("orca.cmd")) return "orca.cmd";
  const name = process.platform === "linux" ? "orca-ide" : process.platform === "win32" ? "orca.exe" : "orca";
  if (found(name)) return name;
  const bundled = "/Applications/Orca.app/Contents/Resources/bin/orca";
  if (process.platform === "darwin" && fs.existsSync(bundled)) return bundled;
  return has ? "" : name;
}

/** An executable called `cmd` on PATH (checked on disk, nothing is run). */
export function onPath(cmd, searchPath = process.env.PATH || "") {
  const exts = process.platform === "win32" ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  // A folder or a plain file with the tool's name is not the tool.
  const runnable = (file) => {
    try {
      if (!fs.statSync(file).isFile()) return false;
      if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch { return false; }
  };
  return searchPath.split(path.delimiter).filter(Boolean)
    .some((dir) => exts.some((ext) => runnable(path.join(dir, cmd + ext))));
}

// npm exec and npx prepend temporary .bin directories. Recommend only a
// command the user can still run after this process exits.
export function cliCommand(env = process.env) {
  const dirs = (env.PATH || "").split(path.delimiter)
    .filter(dir => path.isAbsolute(dir) && path.basename(path.normalize(dir)).toLowerCase() !== ".bin");
  return onPath("memro", dirs.join(path.delimiter)) ? "memro" : "npx memro-cli";
}

// `npx t3` installs T3 without putting it on PATH. Use its newest version.
export const t3Installed = () => {
  const dir = path.join(memroHome(), ".t3", "runtime", "versions");
  let versions = [];
  try { versions = fs.readdirSync(dir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })); } catch { return ""; }
  const exe = versions.map((v) => path.join(dir, v, process.platform === "win32" ? "t3.exe" : "t3")).find((f) => fs.existsSync(f));
  return exe || "";
};

// Terminal handles are scoped to the issuing server. terminal show/send
// both accept --environment, including the id from --host runtime:<id>.
function orcaEnvironment(env) {
  const host = env.ORCA_HOST?.trim() || "";
  // SSH targets belong to the current server. Only paired runtimes
  // change the server that owns the terminal handle.
  const selector = env.ORCA_ENVIRONMENT?.trim() || (host.startsWith("ssh:") ? "" : host.replace(/^runtime:/, ""));
  if ((env.ORCA_PAIRING_CODE && !env.ORCA_ENVIRONMENT) || /^orca:\/\//i.test(selector)) return null;
  return /^local$/i.test(selector) ? "" : selector;
}

const orcaTag = (id, environment) => `orca ${environment ? encodeURIComponent(environment) + " " : ""}${id}@${os.hostname()}`;
export function orcaTerminal(env = process.env) {
  const environment = orcaEnvironment(env);
  return env.ORCA_TERMINAL_HANDLE && environment !== null ? orcaTag(env.ORCA_TERMINAL_HANDLE, environment) : "";
}

export function runOrca(run, bin, workspace, args, options) {
  const { id, environment = "" } = workspace;
  if (typeof id !== "string" || !/^[\w.:-]+$/.test(id) || typeof environment !== "string"
      || /^-|^local$|[\x00-\x1f\x7f]/i.test(environment) || environment !== environment.trim()) throw Error("Invalid Orca destination");
  // Don't let a sender's own remote selection reroute a local terminal.
  const route = environment || (process.env.ORCA_ENVIRONMENT || process.env.ORCA_PAIRING_CODE ? "local" : "");
  if (route) args = [...args, "--environment", route];
  if (process.env.ORCA_PAIRING_CODE) {
    const env = { ...process.env };
    delete env.ORCA_PAIRING_CODE;
    options = { ...options, env };
  }
  if (process.platform === "win32" && /\.cmd$/i.test(bin)) {
    if (!/^[\w .:-]*$/.test(route)) throw Error("Unsafe Orca environment for cmd.exe");
    const command = `"${bin}" ${args.map((arg) => `"${arg}"`).join(" ")}`;
    return run(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${command}"`], { ...options, windowsHide: true });
  }
  return run(bin, args, options);
}

function checkoutPath(dir) {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

function inCheckout(cwd, worktreePath) {
  if (!worktreePath || !path.isAbsolute(worktreePath)) return false;
  const root = checkoutPath(worktreePath);
  let dir = checkoutPath(cwd);
  while (dir !== root && dir !== path.dirname(dir) && !fs.existsSync(path.join(dir, ".git"))) dir = path.dirname(dir);
  return dir === root;
}

function verifyOrca(session, env, run, cwd, workspace) {
  const { id, environment } = workspace;
  const worktree = env.ORCA_WORKTREE_ID || env.ORCA_WORKSPACE_ID;
  const tab = env.ORCA_TAB_ID;
  // Each hook starts a fresh process. Cache only the verdict, never the
  // terminal preview, and don't reuse it across sessions or checkouts.
  const key = createHash("sha256").update(JSON.stringify([session, id, environment, worktree, tab, cwd])).digest("hex");
  const cache = `orca-${session}`;
  const previous = readState(cache);
  if (previous.key === key && previous.until > Date.now()) return previous.verified;
  let verified = false;
  try {
    const raw = runOrca(run, orcaCli(), workspace, ["terminal", "show", "--terminal", id, "--json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 750, maxBuffer: 256 * 1024 });
    const response = JSON.parse(raw);
    // show resolves exactly one handle. Never infer an agent from a title,
    // prompt text or the launcher variables inherited by child shells.
    const terminal = response.result?.terminal;
    const agent = session.split(":")[0].replace(/^claude-code$/, "claude");
    verified = response.ok !== false && terminal?.handle === id && terminal.connected === true && terminal.writable === true
      && !terminal.orphaned && terminal.agentIdentity === agent && (!tab || terminal.tabId === tab)
      && (!worktree || terminal.worktreeId === worktree) && inCheckout(cwd, terminal.worktreePath);
  } catch { /* offline, ambiguous or unrecognized terminal: inbox only */ }
  writeState(cache, { key, until: Date.now() + 1000, verified });
  return verified;
}

// Inherited pane IDs can refer to the parent agent. The native session is
// authoritative, including when the hook runs in a different working directory.
const agentNames = {
  "claude-code": ["claude", "claude-code"], "gemini-cli": ["gemini", "gemini-cli"],
  vscode: ["copilot", "vscode"], cursor: ["cursor", "cursor-agent"],
};
const agentKind = (agent) => String(agent.agent || agent.kind || agent.agent_kind || "").toLowerCase();
const nativeId = (agent) => typeof agent.agent_session === "string" ? agent.agent_session
  : agent.agent_session?.value || agent.agent_session_id || agent.session_id;
export function herdrAgent(agents, session) {
  const [tool, id] = session.split(":");
  if (!id || id.length < 8) return null;
  const matches = agents.filter((a) => sessionMatches(nativeId(a), session));
  if (matches.length !== 1 || !matches[0].pane_id) return null;
  if (agents.filter((a) => a.pane_id === matches[0].pane_id).length !== 1) return null;
  const kind = agentKind(matches[0]);
  if (kind && !(agentNames[tool] || [tool]).includes(kind)) return null;
  return matches[0];
}

export function listHerdr(run, where, timeout = 180) {
  const data = JSON.parse(run("herdr", [...where, "agent", "list"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout, maxBuffer: 256 * 1024,
  }));
  return data.result?.agents || data.agents || [];
}

// Compare paths in the target's syntax, independently of the sender's OS.
function sameDirectory(left, right) {
  if (!left || !right) return false;
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(right);
  const api = windows ? path.win32 : path.posix;
  const normalize = (s) => {
    const dir = api.resolve(s);
    return windows ? dir.toLowerCase() : dir;
  };
  return api.isAbsolute(left) && api.isAbsolute(right) && normalize(left) === normalize(right);
}

function foreground(agent, run, where, timeout) {
  if (agent.foreground_pid && agent.foreground_cwd) return { pid: agent.foreground_pid, cwd: agent.foreground_cwd };
  const data = JSON.parse(run("herdr", [...where, "pane", "process-info", "--pane", agent.pane_id], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout, maxBuffer: 256 * 1024,
  }));
  const info = data.result?.process_info;
  if (info?.pane_id !== agent.pane_id || info.foreground_processes?.length !== 1) return null;
  return info.foreground_processes[0];
}

// A Codex hook on Windows can be wrapped in PowerShell or cmd. Only inspect
// this hook's parent chain, stop at the first non-shell process, and never
// take the pane or a PID from a message. A failed lookup leaves the inbox intact.
function windowsCodexParent(parent, run, remaining) {
  if (!Number.isSafeInteger(parent) || parent <= 1 || remaining < 1) return null;
  const shell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = `$ErrorActionPreference = 'Stop'
    $n = ${parent}
    for ($i = 0; $i -lt 6; $i++) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$n" -Property Name,ParentProcessId,CreationDate
      if (!$p -or ($childTime -and $p.CreationDate -gt $childTime)) { break }
      if ($p.Name -eq 'codex.exe') { Write-Output $n; break }
      if ($p.Name -notin @('powershell.exe','pwsh.exe','cmd.exe','bash.exe','sh.exe')) { break }
      $childTime = $p.CreationDate
      $n = $p.ParentProcessId
    }`;
  const pid = Number(run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    timeout: Math.min(1200, remaining), maxBuffer: 256,
  }).trim());
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

// Direct parent works without a process utility. When a POSIX shell wraps
// the hook, walk only its parents, within the same overall lookup deadline.
function hasParent(target, parent, platform, run, deadline) {
  for (let i = 0; i < 6 && Number.isSafeInteger(parent) && parent > 1; i++) {
    if (target === parent) return true;
    const remaining = Math.floor(deadline - performance.now());
    if (platform === "win32" || remaining <= 0) break;
    const row = run("ps", ["-p", String(parent), "-o", "ppid=,comm="], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: Math.min(30, remaining), maxBuffer: 128,
    }).trim().match(/^(\d+)\s+(.+)$/);
    // Never walk past another agent and bind a child to its parent's pane.
    if (!row || !/^(?:sh|bash|zsh|dash|fish|pwsh)$/.test(path.posix.basename(row[2]))) return false;
    parent = Number(row[1]);
  }
  return false;
}

const unidentifiedCodex = (a) => agentKind(a) === "codex" && a.pane_id && a.terminal_id && !nativeId(a) && !a.agent_session;
export function sameHerdrProcess(agents, session, workspace, run, where) {
  if (!session.startsWith("codex:") || workspace.source !== "codex_ancestry" ||
      !workspace.terminal_id || !Number.isSafeInteger(workspace.pid) || workspace.pid <= 1 ||
      agents.some((a) => sessionMatches(nativeId(a), session))) return null;
  const rows = agents.filter((a) => a.pane_id === workspace.id);
  const agent = rows[0];
  if (rows.length !== 1 || !unidentifiedCodex(agent) || agent.terminal_id !== workspace.terminal_id) return null;
  const proc = foreground(agent, run, where, 5000);
  return proc?.pid === workspace.pid && sameDirectory(proc.cwd, workspace.cwd) ? agent : null;
}

export function discoverHerdr(session, cwd, {
  env = process.env, run = execFileSync, parent = process.ppid, platform = process.platform,
  now = Date.now(), cached = null, onUnavailable,
} = {}) {
  const key = [session, env.HERDR_SESSION || "default", cwd].join("\n");
  if (cached?.key === key && cached.until > now) return { workspace: cached.workspace, cache: cached };
  const result = (workspace) => ({ workspace, cache: { key, workspace, until: now + (workspace.verified ? 10000 : 1000) } });
  const unknown = () => result({ kind: "unknown", id: null, verified: false });
  try {
    const deadline = performance.now() + (platform === "win32" ? 1400 : 180);
    const where = (env.HERDR_SESSION || env.HERDR_ENV === "1") ? ["--session", env.HERDR_SESSION || "default"] : [];
    const agents = listHerdr(run, where);
    const match = herdrAgent(agents, session);
    if (match) return result({ kind: "herdr", id: match.pane_id, verified: true });
    if (!session.startsWith("codex:") || agents.some((a) => sessionMatches(nativeId(a), session))) return unknown();
    const candidates = agents.filter((a) => unidentifiedCodex(a) && sameDirectory(a.foreground_cwd || a.cwd, cwd));
    // Multiple panes can run Codex in the same checkout. Directory alone
    // proves nothing. Require exactly one ancestry match within the budget.
    const processes = [];
    for (const agent of candidates) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return unknown();
      const proc = foreground(agent, run, where, Math.min(80, remaining));
      if (sameDirectory(proc?.cwd, cwd) && Number.isSafeInteger(proc.pid) && proc.pid > 1) processes.push({ agent, proc });
    }
    let matchByPid;
    const ancestor = platform === "win32" && processes.length && !processes.some(({ proc }) => proc.pid === parent)
      ? windowsCodexParent(parent, run, Math.floor(deadline - performance.now())) : parent;
    for (const { agent, proc } of processes) {
      if (!hasParent(proc.pid, ancestor, platform, run, deadline)) continue;
      if (matchByPid) return unknown();
      matchByPid = { kind: "herdr", id: agent.pane_id, verified: true, source: "codex_ancestry",
        terminal_id: agent.terminal_id, pid: proc.pid, cwd };
    }
    return matchByPid ? result(matchByPid) : unknown();
  } catch (error) {
    if (error.code !== "ENOENT" && !cached?.unavailable) onUnavailable?.();
    const failed = unknown();
    failed.cache.unavailable = true;
    return failed;
  }
}

/** One adapter table owns workspace detection across terminal tools. */
export const WORKSPACE_ADAPTERS = [
  { kind: "herdr", detect(session, env, run, cwd) {
    if (env.HERDR_ENV !== "1") return null;
    const resolved = discoverHerdr(session, cwd, { env, run, cached: herdrCache.get(session) });
    herdrCache.set(session, resolved.cache);
    return resolved.workspace.verified ? resolved.workspace : { kind: "herdr", id: null, verified: false };
  } },
  { kind: "orca", detect(session, env, run, cwd) {
    if (!env.ORCA_TERMINAL_HANDLE) return null;
    const environment = orcaEnvironment(env);
    const workspace = { kind: "orca", id: env.ORCA_TERMINAL_HANDLE, verified: false };
    // A pairing code is a credential, never a shareable server selector.
    if (environment === null) return workspace;
    if (environment) workspace.environment = environment;
    const known = env.ORCA_AGENT_SESSION_ID || env.ORCA_SESSION_ID || "";
    workspace.verified = known ? sessionMatches(known, session) : verifyOrca(session, env, run, cwd, workspace);
    return workspace;
  } },
  { kind: "t3", detect(session, env) {
    if (!env.T3CODE_THREAD_ID) return null;
    const known = env.T3CODE_AGENT_SESSION_ID || env.T3CODE_SESSION_ID || "";
    return { kind: "t3", id: env.T3CODE_THREAD_ID, verified: sessionMatches(known, session) };
  } },
  { kind: "vscode", detect(_session, env) {
    const terminal = String(env.TERM_PROGRAM || "").toLowerCase();
    return terminal.includes("vscode") || env.VSCODE_PID ? { kind: "vscode", id: env.VSCODE_TERM_ID || null, verified: false } : null;
  } },
  { kind: "terminal", detect(_session, env) {
    const terminal = String(env.TERM_PROGRAM || "").toLowerCase();
    const id = env.WT_SESSION || env.TERM_SESSION_ID || env.ITERM_SESSION_ID || null;
    return id || terminal ? { kind: "terminal", id, verified: false } : null;
  } },
];

/** Identify the terminal adapter without trusting inherited pane ids. */
export function detectWorkspace(session, env = process.env, run = execFileSync, cwd = process.cwd()) {
  let fallback;
  for (const adapter of WORKSPACE_ADAPTERS) {
    const result = adapter.detect(session, env, run, cwd);
    if (result?.verified) return result;
    fallback ||= result;
  }
  return fallback || { kind: "unknown", id: null, verified: false };
}

export function workspaceTag(workspace, env = process.env) {
  if (!workspace?.verified || !workspace.id || !["herdr", "orca", "t3"].includes(workspace.kind)) return "";
  if (workspace.kind === "orca") return orcaTag(workspace.id, workspace.environment);
  return workspace.kind === "herdr" ? `herdr ${env.HERDR_SESSION || "default"} ${workspace.id}@${os.hostname()}` : `${workspace.kind} ${workspace.id}@${os.hostname()}`;
}
