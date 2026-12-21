import os from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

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
  { kind: "orca", detect(session, env) {
    if (!env.ORCA_TERMINAL_HANDLE) return null;
    const known = env.ORCA_AGENT_SESSION_ID || env.ORCA_SESSION_ID || "";
    return { kind: "orca", id: env.ORCA_TERMINAL_HANDLE, verified: sessionMatches(known, session) };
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
export function detectWorkspace(session, env = process.env, run = execFileSync) {
  for (const adapter of WORKSPACE_ADAPTERS) {
    const result = adapter.detect(session, env, run);
    if (result) return result;
  }
  return { kind: "unknown", id: null, verified: false };
}

export function workspaceTag(workspace, env = process.env) {
  if (!workspace?.verified || !workspace.id || !["herdr", "orca", "t3"].includes(workspace.kind)) return "";
  return workspace.kind === "herdr" ? `herdr ${env.HERDR_SESSION || "default"} ${workspace.id}@${os.hostname()}` : `${workspace.kind} ${workspace.id}@${os.hostname()}`;
}
