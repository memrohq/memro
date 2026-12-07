import os from "node:os";
import { execFileSync } from "node:child_process";

const sessionPart = (value = "") => String(value).split(":").at(-1).toLowerCase();
const herdrCache = new Map();
const matchesSession = (known, expected) => {
  const a = sessionPart(known), b = sessionPart(expected);
  return !!a && !!b && (a === b || a.split("-")[0] === b || b.split("-")[0] === a);
};

/** Identify the terminal adapter without trusting inherited pane ids. */
export function detectWorkspace(session, env = process.env, run = execFileSync) {
  const id = sessionPart(session);
  if (env.HERDR_ENV === "1") {
    const cacheKey = `${env.HERDR_SESSION || "default"}:${id}`;
    const cached = herdrCache.get(cacheKey);
    if (cached && cached.until > Date.now()) return cached.workspace;
    let matches = [];
    try {
      const raw = run("herdr", ["--session", env.HERDR_SESSION || "default", "agent", "list"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500, maxBuffer: 256 * 1024 });
      const parsed = JSON.parse(raw || "{}");
      matches = (parsed?.result?.agents || parsed?.agents || []).filter((a) => matchesSession(a.agent_session?.value, id));
    } catch { /* unverified means inbox only */ }
    const unique = matches.length === 1;
    const workspace = { kind: "herdr", id: unique ? matches[0].pane_id || null : env.HERDR_PANE_ID || null, verified: unique && !!matches[0].pane_id };
    herdrCache.set(cacheKey, { workspace, until: Date.now() + 1000 });
    return workspace;
  }
  if (env.ORCA_TERMINAL_HANDLE) {
    const known = env.ORCA_AGENT_SESSION_ID || env.ORCA_SESSION_ID || "";
    return { kind: "orca", id: env.ORCA_TERMINAL_HANDLE, verified: matchesSession(known, id) };
  }
  if (env.T3CODE_THREAD_ID) {
    const known = env.T3CODE_AGENT_SESSION_ID || env.T3CODE_SESSION_ID || "";
    return { kind: "t3", id: env.T3CODE_THREAD_ID, verified: matchesSession(known, id) };
  }
  const terminal = String(env.TERM_PROGRAM || "").toLowerCase();
  if (terminal.includes("vscode") || env.VSCODE_PID) return { kind: "vscode", id: env.VSCODE_TERM_ID || null, verified: false };
  const terminalID = env.WT_SESSION || env.TERM_SESSION_ID || env.ITERM_SESSION_ID || null;
  if (terminalID || terminal) return { kind: "terminal", id: terminalID, verified: false };
  return { kind: "unknown", id: null, verified: false };
}

export function sessionMatches(known, expected) { return matchesSession(known, expected); }

export function workspaceTag(workspace, env = process.env) {
  if (!workspace?.verified || !workspace.id || !["herdr", "orca", "t3"].includes(workspace.kind)) return "";
  return workspace.kind === "herdr" ? `herdr ${env.HERDR_SESSION || "default"} ${workspace.id}@${os.hostname()}` : `${workspace.kind} ${workspace.id}@${os.hostname()}`;
}
