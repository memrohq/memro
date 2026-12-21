import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readState, writeState } from "./status.js";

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

/** One adapter table owns workspace detection across terminal tools. */
export const WORKSPACE_ADAPTERS = [
  { kind: "herdr", detect(session, env, run) {
    if (env.HERDR_ENV !== "1") return null;
    const id = sessionPart(session);
    const cacheKey = `${env.HERDR_SESSION || "default"}:${id}`;
    const cached = herdrCache.get(cacheKey);
    if (cached && cached.until > Date.now()) return cached.workspace;
    let matches = [];
    try {
      const raw = run("herdr", ["--session", env.HERDR_SESSION || "default", "agent", "list"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500, maxBuffer: 256 * 1024 });
      const parsed = JSON.parse(raw || "{}");
      matches = (parsed?.result?.agents || parsed?.agents || []).filter((a) => sessionMatches(a.agent_session?.value, session));
    } catch { /* unverified means inbox only */ }
    const unique = matches.length === 1;
    const workspace = { kind: "herdr", id: unique ? matches[0].pane_id || null : env.HERDR_PANE_ID || null, verified: unique && !!matches[0].pane_id };
    herdrCache.set(cacheKey, { workspace, until: Date.now() + 1000 });
    return workspace;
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
  for (const adapter of WORKSPACE_ADAPTERS) {
    const result = adapter.detect(session, env, run, cwd);
    if (result) return result;
  }
  return { kind: "unknown", id: null, verified: false };
}

export function workspaceTag(workspace, env = process.env) {
  if (!workspace?.verified || !workspace.id || !["herdr", "orca", "t3"].includes(workspace.kind)) return "";
  if (workspace.kind === "orca") return orcaTag(workspace.id, workspace.environment);
  return workspace.kind === "herdr" ? `herdr ${env.HERDR_SESSION || "default"} ${workspace.id}@${os.hostname()}` : `${workspace.kind} ${workspace.id}@${os.hostname()}`;
}
