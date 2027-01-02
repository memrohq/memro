// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Claude Code and Codex hook that claims every file before the agent edits it,
// so coordination no longer depends on the model remembering to call
// claim_task (memro ADR 0019). `memro connect` copies this file to
// ~/.memro/hooks/ and runs it as `node memro-hook.mjs <claude-code|codex>`, so
// it must import nothing but Node built-ins. The two tools share a hook format;
// they differ in how an edit names its files (below) and in events (Codex has
// no Notification).
//
// PreToolUse (Claude Code's Edit, Write, MultiEdit, NotebookEdit; Codex's
// apply_patch): claim each file for this session. Re-claiming extends the lease, so editing is the
// heartbeat. A file another session holds in the same checkout is denied with
// who holds it; in another worktree or clone the edit goes ahead with a
// warning, because separate branches only meet at merge time.
// Status: UserPromptSubmit → working, Notification or PermissionRequest →
// waiting for the user, Stop → idle. The status is a lease on
// agents/<session> whose intent is "<state> · <folder>", so `memro agents`
// and get_active_work list it, and it disappears when the window closes.
// Messages: `memro send <session> "…"` leaves an intent on inbox/<session>.
// Claude and Codex read it on prompts, tool calls and Stop (which can wake them).
// Files are held for one turn: a Stop with no new messages releases them, so
// an idle agent never blocks anyone and nobody has to ask it to let go.
// Inside herdr the status also records the pane, so `memro send` can prompt an
// idle agent on this machine through herdr (it runs no hooks while idle).
// SessionEnd: release every lease this session holds.
//
// Any failure (no key, offline, slow server) lets the edit through: a memory
// service being down must never stop someone's work. The one exception is the
// server saying "too many requests": the edit is refused with a retry, since
// letting it through unclaimed is how agents overwrite each other at scale.

import { hasSecret } from "./memory-secrets.js";
import { coordinatorFetch, CoordinatorError, checkReceipt } from "./coordinator-response.js";
import { execFile, execFileSync, spawn } from "./child.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readSeen, seenFile, withReceiptLock } from "./inbox-seen.js";
import { symbolStatus } from "./symbol-status.js";
import { changedSnapshotAsync, readState, setConflicts, shouldRefreshStatus, staleStatus, stateFile, writeState } from "./status.js";
import { asksPerson, firstSighting, isTaskPrompt, notesFile, startsTasks, startTask, takeTask, TASK_CHECK_MS, TASK_TOOLS, tasksFor, terminalText, workingNote } from "./task-pickup.js";
export { workingNote };
import { detectWorkspace, discoverHerdr, shortSessionId, workspaceTag } from "./workspace.js";
import * as coordination from "./conflicts.js";
import { gitGuard } from "./git-guard.js";
import { appendLog, memroHome } from "./home.js";
import { accountConfig, readCredentials } from "./keychain.js";
import { observePR, ownedPRs, prIntent, prNotices, usesPRSnapshots } from "./pr-events.js";
import { installingHooks, readHookVersion } from "./hook-version.js";

const CLAUDE_EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const TIMEOUT_MS = 800;
const INBOX_TIMEOUT_MS = 2000;
const STATUS_TTL = 7200; // the server's maximum; SessionEnd clears it sooner
// A held file is usually freed within a minute (files are held for one turn),
// so wait for it before refusing: an agent running on its own would otherwise
// give up on its task. MEMRO_HOOK_WAIT_SECONDS changes it; keep it below the
// PreToolUse hook timeout in clients.js (90 s).
const waitMs = () => Number(process.env.MEMRO_HOOK_WAIT_SECONDS ?? 60) * 1000;
// Each edit holds its file this long, and the next edit renews it, so a file
// the agent is done with frees up soon instead of at the end of its turn (the
// benchmark spent half its time waiting on turn-long holds). Uncommitted work
// stays protected from git by the agent's status, not by its file holds.
const holdSeconds = () => Number(process.env.MEMRO_HOOK_HOLD_SECONDS ?? 45);
const POLL_MS = 3000;
const STATES = { SessionStart: "idle", UserPromptSubmit: "working", Notification: "waiting_for_you", PermissionRequest: "waiting_for_you", Stop: "idle", Interrupt: "idle" };

// Task context is inherited by hooks launched from a supervised task run.
// Keep it on every coordination write so the task event log can reconstruct
// activity across local, remote and hosted agents.
const taskContext = () => ({
  ...(process.env.MEMRO_TASK_ID ? { task_id: process.env.MEMRO_TASK_ID } : {}),
  ...(process.env.MEMRO_ATTEMPT_ID ? { attempt_id: process.env.MEMRO_ATTEMPT_ID } : {}),
});

/** The files an apply_patch edit touches, from its "*** Add/Update/Delete File:" and "*** Move to:" lines. */
export const patchFiles = (patch = "") => [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1].trim());

export const TOOLS = {
  "claude-code": {
    name: "Claude Code",
    files: (i) => (CLAUDE_EDITS.has(i.tool_name) ? [i.tool_input?.file_path || i.tool_input?.notebook_path].filter(Boolean) : []),
  },
  codex: {
    name: "Codex",
    // Codex reports every file edit as apply_patch, with the patch in `command`.
    files: (i) => (["apply_patch", "Edit", "Write"].includes(i.tool_name) ? patchFiles(i.tool_input?.command) : []),
  },
};
// These tools' adapters (below) turn their events into Claude Code's shape.
for (const [id, name] of [["gemini-cli", "Gemini CLI"], ["cursor", "Cursor"], ["opencode", "OpenCode"],
  ["antigravity", "Antigravity"], ["vscode", "VS Code / Copilot"], ["windsurf", "Windsurf"]]) {
  // OpenCode's patch tool arrives as apply_patch, like Codex's.
  TOOLS[id] = { name, files: (i) => (i.tool_name === "apply_patch" ? patchFiles(i.tool_input?.command) : TOOLS["claude-code"].files(i)) };
}

const first = (...v) => v.find((x) => typeof x === "string" && x) || "";
const asObject = (v) => { if (typeof v !== "string") return v || {}; try { return JSON.parse(v); } catch { return {}; } };
const toolDir = (args) => first(args.workdir, args.cwd, args.directory);
const editInput = (args) => ({ ...(toolDir(args) && { workdir: toolDir(args) }), file_path: first(args.file_path, args.filePath, args.path, args.target_file) });

/** Per tool: `in` turns its hook input into Claude Code's (null to ignore the
 * event), `out` turns the reply back into its format (null when it has no way
 * to say it, e.g. a note on a tool call in Gemini CLI). */
export const ADAPTERS = {
  "gemini-cli": {
    in(raw) {
      const event = { SessionStart: "SessionStart", BeforeTool: "PreToolUse", AfterTool: "PostToolUse", BeforeAgent: "UserPromptSubmit", AfterAgent: "Stop", SessionEnd: "SessionEnd", Notification: "Notification" }[raw.hook_event_name];
      if (!event) return null;
      const args = asObject(raw.tool_input);
      const tool = raw.tool_name === "run_shell_command" ? "Bash" : ["write_file", "replace"].includes(raw.tool_name) ? "Edit" : raw.tool_name;
      // Gemini has no structured exit code. A missing or unfamiliar footer
      // cannot establish success, even if the command produced output.
      const response = raw.tool_response;
      const exit = [response?.llmContent, response?.returnDisplay].filter(v => typeof v === "string")
        .map(text => text.match(/^Exit Code:[ \t]*(-?\d+)[ \t]*$/im)?.[1]).find(v => v != null);
      const failed = !!(raw.is_error || response?.error);
      return { ...raw, hook_event_name: event, tool_name: tool, is_error: failed,
        exit_code: exit, result_unknown: event === "PostToolUse" && exit == null && !failed,
        tool_input: tool === "Bash" ? { command: args.command, workdir: toolDir(args) } : tool === "Edit" ? editInput(args) : args };
    },
    out(event, r) {
      if (!r) return null;
      const h = r.hookSpecificOutput;
      if (h?.permissionDecision === "deny") return { decision: "deny", reason: h.permissionDecisionReason };
      // AfterAgent: a denied response goes back to the agent as a new prompt.
      if (r.decision === "block") return { decision: "deny", reason: r.reason };
      if (event === "UserPromptSubmit" && h?.additionalContext) return { hookSpecificOutput: { hookEventName: "BeforeAgent", additionalContext: h.additionalContext } };
      return null;
    },
  },
  antigravity: {
    in(raw) {
      const event = { SessionStart: "SessionStart", PreInvocation: "UserPromptSubmit", PreToolUse: "PreToolUse", PostToolUse: "PostToolUse", Stop: "Stop" }[raw.hookEventName];
      if (!event || !raw.conversationId || (event === "Stop" && raw.fullyIdle === false)) return null;
      const args = asObject(raw.toolCall?.args ?? raw.toolCall?.arguments ?? raw.toolCall?.input);
      const name = raw.toolCall?.name;
      const edit = ["write_to_file", "replace_file_content", "multi_replace_file_content"].includes(name);
      const shell = name === "run_command";
      const input = edit ? editInput({ ...args, file_path: first(args.TargetFile, args.file_path) })
        : shell ? { command: args.CommandLine, workdir: args.Cwd } : args;
      return { hook_event_name: event, session_id: raw.conversationId, cwd: first(raw.cwd, raw.workspacePaths?.[0]),
        prompt: first(raw.lastUserInput), tool_name: edit ? "Edit" : shell ? "Bash" : name,
        tool_input: input, tool_response: raw.result, is_error: !!raw.error,
        result_unknown: event === "PostToolUse" && raw.result == null && !raw.error,
        status_only: !name || (edit && !input.file_path) };
    },
    out(event, reply) {
      const h = reply?.hookSpecificOutput;
      if (event === "PreToolUse" && h?.permissionDecision === "deny") return { decision: "deny", reason: h.permissionDecisionReason };
      if (event === "Stop" || event === "PreToolUse") return { decision: "allow" };
      if (event === "PostToolUse") return {};
      if (reply?.inbox) return { injectSteps: [{ systemMessage: { systemMessage: reply.inbox } }] };
      return null;
    },
  },
  vscode: {
    in(raw) {
      if (!raw.session_id || raw.parent_agent_id) return null;
      const args = asObject(raw.tool_input);
      const edit = ["Write", "Edit"].includes(raw.tool_name);
      return { ...raw, tool_input: edit ? editInput(args) : args,
        status_only: raw.hook_event_name === "Stop" };
    },
  },
  windsurf: {
    in(raw) {
      const event = { pre_user_prompt: "UserPromptSubmit", post_cascade_response: "Stop" }[raw.agent_action_name];
      if (!event || !raw.trajectory_id) return null;
      return { hook_event_name: event, session_id: raw.trajectory_id, cwd: first(raw.cwd, raw.tool_info?.cwd),
        prompt: first(raw.tool_info?.user_prompt), status_only: true };
    },
  },
  cursor: {
    in(raw) {
      const base = { workdir: raw.workdir, session_id: raw.conversation_id || raw.session_id, cwd: first(raw.cwd, raw.workspace_roots?.[0]) };
      switch (raw.hook_event_name) {
        case "beforeShellExecution": return { ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: raw.command } };
        // Shell runs through beforeShellExecution; preToolUse is used for file writes.
        case "preToolUse": return ["Write", "Delete"].includes(raw.tool_name)
          ? { ...base, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: editInput(asObject(raw.tool_input)) } : null;
        case "beforeSubmitPrompt": return { ...base, hook_event_name: "UserPromptSubmit", prompt: raw.prompt };
        case "stop": return { ...base, hook_event_name: "Stop", stop_hook_active: (raw.loop_count || 0) > 0, transcript_path: raw.transcript_path };
        case "sessionEnd": return { ...base, hook_event_name: "SessionEnd" };
        default: return null;
      }
    },
    out(event, r) {
      if (!r) return null;
      const h = r.hookSpecificOutput;
      if (h?.permissionDecision === "deny") return { permission: "deny", agent_message: h.permissionDecisionReason, user_message: h.permissionDecisionReason };
      // stop: a follow-up message is submitted as the next prompt.
      if (r.decision === "block") return { followup_message: r.reason };
      return null;
    },
  },
};

// Hooks are launched as short lived processes. Bound every event below the
// common 10 second hook deadline; SessionEnd is configured to 3 seconds for
// Codex. Network helpers have their own shorter aborts, and this outer guard
// protects against a stalled coordinator or an adapter path that forgets one.
const PROMPT_BUDGET_MS = Number(process.env.MEMRO_HOOK_PROMPT_BUDGET_MS) || 10_000;
const EVENT_BUDGET_MS = Number(process.env.MEMRO_HOOK_EVENT_BUDGET_MS) || 10_000;
const TOOL_EVENT_BUDGET_MS = Number(process.env.MEMRO_HOOK_TOOL_EVENT_BUDGET_MS) || 90_000;
const SESSION_END_BUDGET_MS = Number(process.env.MEMRO_HOOK_SESSION_END_BUDGET_MS) || 3000;

/** handle(), but a prompt that isn't answered within the budget falls back to
 * the local rules (the reply a session without an account gets). */
async function handleInBudget(input, cfg, tool, budgetMs) {
  budgetMs ??= input.hook_event_name === "UserPromptSubmit" ? PROMPT_BUDGET_MS
    : input.hook_event_name === "SessionEnd" ? SESSION_END_BUDGET_MS
      : ["PreToolUse", "PostToolUse"].includes(input.hook_event_name) ? TOOL_EVENT_BUDGET_MS : EVENT_BUDGET_MS;
  let timer;
  const delivery = new AbortController();
  const late = new Promise((done) => {
    timer = setTimeout(() => { delivery.abort(); done(LATE); }, Math.max(1, Math.floor(budgetMs * 0.8)));
  });
  // Start after arming the deadline. Several legacy sync probes can block the
  // event loop briefly; their configured child-process timeouts remain the cap.
  const started = Date.now();
  const full = Promise.resolve().then(() => handle(input, cfg, tool, undefined, delivery.signal));
  let outcome = input.hook_event_name === "UserPromptSubmit" ? "prompt-over-budget" : `${input.hook_event_name || "hook"}-over-budget`;
  try {
    const out = await Promise.race([full, late]);
    if (out !== LATE) {
      // How long each event took, for `memro doctor` (#283).
      const session = sessionOf(input, tool);
      const event = input.hook_event_name || "hook";
      const ms = Math.max(0, Date.now() - started);
      log({ tool, session, event, outcome: "hook-done", ms }, true);
      // Local diagnostics stay local by default. No prompt, command or path
      // belongs in the optional account timing sample.
      if (process.env.MEMRO_SHARE_HOOK_TIMING === "1" && cfg?.api && cfg.apiKey && !cfg.localOnly &&
          sharesIntents() && /^(SessionStart|SessionEnd|UserPromptSubmit|PreToolUse|PostToolUse|Stop)$/.test(event)) {
        const timing = { session, outcome: "hook-timing", tool: process.platform + "/" + event, detail: ms + " ms" };
        reports.push(call(cfg, "/coordination/events", { events: [timing] }, session, INBOX_TIMEOUT_MS).catch(() => {}));
      }
      return out;
    }
  } catch {
    outcome = input.hook_event_name === "UserPromptSubmit" ? "prompt-failed" : `${input.hook_event_name || "hook"}-failed`;
  } finally {
    clearTimeout(timer);
  }
  if (input.hook_event_name !== "UserPromptSubmit" || !cfg) {
    log({ tool, session: sessionOf(input, tool), outcome }, true);
    return null;
  }
  const session = sessionOf(input, tool);
  log({ tool, session, outcome }, true);
  // Do not re-enter the coordination facade after the deadline: it can start
  // another Git or local coordinator probe. The local rules response is safe
  // to build without network work.
  return rulesOnly(input, tool);
}
const LATE = Symbol("late");

/** Run one hook event for `tool`: its native input in, its native reply out (or null). */
export async function run(raw, cfg, tool, budgetMs, guard = gitGuard) {
  const received = Date.now();
  const adapter = ADAPTERS[tool];
  const mapped = adapter ? adapter.in(raw) : raw;
  const stamp = raw?.memro_event_at_ms;
  const input = mapped && { ...mapped, memro_event_at_ms:
    Number.isSafeInteger(stamp) && stamp > 0 && stamp <= received ? stamp : received };
  if (!cfg?.messagesOnly && input?.hook_event_name === "PermissionRequest") input.memro_approval = cfg ? await offerApproval(input, tool) : null;
  const deadline = Date.now() + Math.floor((budgetMs ?? TOOL_EVENT_BUDGET_MS) * 0.8);
  const out = input ? await handleInBudget(input, cfg, tool, budgetMs) : null;
  const reply = adapter?.out ? adapter.out(input?.hook_event_name ?? raw.hookEventName, out) : out;
  if (!input || !cfg || cfg.messagesOnly) return reply;
  const session = sessionOf(input, tool);
  if (input.memro_approval) return remoteAnswer(input, cfg, tool, session);
  return guard(input, reply, { tool, session, deadline, command: commandOf(input), gitDirectory, wipes: GIT_WIPES,
    active: () => call(cfg, "/coordination/active", undefined, session, 300),
    publish: (body) => call(cfg, "/coordination/intent", body, session, 300) });
}

/** What another device may answer, when this machine's user allowed that. Only
 * Claude Code shows its own prompt while the hook waits; Codex would hold the
 * prompt back from the person sitting here. */
async function offerApproval(input, tool) {
  if (tool !== "claude-code") return null;
  try {
    const local = JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", "local.json"), "utf8"));
    if (local.remote_control !== true || local.enabled === false || local.share_intents === false) return null;
    return (await import("./remote-runner.js")).pendingApproval(input, redactTask);
  } catch { return null; }
}

/** Wait beside the local prompt for a remote answer. No answer means no
 * decision: the local prompt stays, and nothing is approved by default. */
async function remoteAnswer(input, cfg, tool, session) {
  const pending = input.memro_approval;
  const current = () => { const s = readState(session); return s.request_id === pending.request_id && !s.status_failed; };
  if (!current()) return null;
  const { waitForApproval } = await import("./remote-runner.js");
  const answer = await waitForApproval(pending, { key: cfg.apiKey, session, current, waitMs: APPROVAL_WAIT_MS });
  if (!answer && !current()) return null; // answered here, or another prompt replaced it
  await postStatus(cfg, session, answer ? "working" : "waiting_for_you", readState(session).repo, readTask(session), input.cwd, tool,
    { fastEvent: true, approval: null }).catch(() => {});
  return answer && { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: answer === "approve" ? { behavior: "allow" }
    : { behavior: "deny", message: "The user denied this from another device." } } };
}
const APPROVAL_WAIT_MS = Number(process.env.MEMRO_APPROVAL_WAIT_MS) || 570_000; // under the 600 s hook timeout

/** This window as a lease holder: two windows are two holders. Every window's
 * MCP tools share the bare tool id (the MCP URL's ?session_id=<tool>). */
/** Whether /health came from our coordinator, so the token may be sent to it. One
 * from before proofs is trusted only while the process it recorded is running. */
export function coordinatorProven(body, token, nonce, pid) {
  if (typeof body.proof === "string") return body.proof === createHmac("sha256", token).update(nonce).digest("hex");
  try { return Number(pid) > 0 && process.kill(Number(pid), 0); } catch { return false; }
}

export function sessionOf(input, tool = "claude-code") {
  const hosted = process.env.MEMRO_SESSION_ID;
  if (/^memro-hosted:[0-9a-f-]{36}$/i.test(hosted || "")) return hosted;
  const id = String(input.session_id || "unknown");
  return `${tool}:${shortSessionId(id, tool)}`;
}

const gitOutput = (cwd, ...args) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
  } catch {
    return "";
  }
};
const git = (cwd, ...args) => gitOutput(cwd, ...args).trim();
const gitAsync = (cwd, ...args) => new Promise((resolve) => execFile("git", args, {
  cwd: cwd || process.cwd(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  timeout: 1000, killSignal: "SIGTERM", windowsHide: true,
}, (_error, stdout) => resolve(String(stdout || "").trim())));
export const repoOfAsync = async (cwd = process.cwd()) => {
  let top = path.resolve(cwd || process.cwd());
  while (path.dirname(top) !== top && !fs.existsSync(path.join(top, ".git"))) top = path.dirname(top);
  let gitDir = path.join(top, ".git");
  try {
    if (fs.statSync(gitDir).isFile()) {
      const pointer = fs.readFileSync(gitDir, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1];
      if (pointer) {
        gitDir = path.resolve(top, pointer);
        const commonDir = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
        if (commonDir) gitDir = path.resolve(gitDir, commonDir);
      }
    }
    const config = fs.readFileSync(path.join(gitDir, "config"), "utf8");
    const origin = config.match(/^\s*\[remote "origin"\]([^[]*)/m)?.[1] || "";
    const remote = origin.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim() || "";
    if (remote) return remote.replace(/\.git$/, "").split(/[/:]/).pop();
  } catch { /* no repo remote: preserve the sync repoOf fallback */ }
  return posix(path.resolve(cwd || process.cwd()));
};
const checkoutOfAsync = async (cwd = process.cwd()) => {
  let existing = path.resolve(cwd || process.cwd());
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  let top = existing;
  while (path.dirname(top) !== top && !fs.existsSync(path.join(top, ".git"))) top = path.dirname(top);
  if (!fs.existsSync(path.join(top, ".git"))) top = existing;
  return posix(top) + `@${os.hostname()}`;
};

// Repository identity is stable while hook events stream through one process.
// Keep locate() from repeating Git probes for the same checkout on each event.
const repoLocationCache = new Map();
function repoLocation(dir) {
  const key = path.resolve(dir);
  const cached = repoLocationCache.get(key);
  if (cached && Date.now() - cached.at < 30_000) return cached;
  let existing = key;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  let probe = existing;
  while (path.dirname(probe) !== probe && !fs.existsSync(path.join(probe, ".git"))) probe = path.dirname(probe);
  // Ask Git once from the exact directory spelling so short paths and
  // symlinks get Git's prefix. Preserve the empty prefix at the root. An
  // extra newline in either path must force separate, unambiguous probes.
  const hasGit = fs.existsSync(path.join(probe, ".git"));
  const fields = hasGit ? gitOutput(existing, "rev-parse", "--path-format=absolute",
    "--show-toplevel", "--git-common-dir", "--show-prefix").split(/\r?\n/) : [];
  let [top = "", common = "", prefix = ""] = fields;
  // Older Git may echo an unknown option. Fall back for ambiguous lines too.
  if (hasGit && (fields.length !== 4 || fields[3] !== "" || !path.isAbsolute(top) || !path.isAbsolute(common))) {
    top = git(probe, "rev-parse", "--show-toplevel");
    common = top ? git(top, "rev-parse", "--path-format=absolute", "--git-common-dir") : "";
    prefix = top ? git(existing, "rev-parse", "--show-prefix") : "";
  }
  const remote = top ? git(top, "remote", "get-url", "origin") : "";
  const info = { at: Date.now(), top, remote, repo: (remote ? remote.replace(/\.git$/, "").split(/[/:]/).pop() : "") || path.basename(common ? path.dirname(common) : top),
    prefix, checkout: `${posix(top || existing)}@${os.hostname()}` };
  repoLocationCache.set(key, info);
  return info;
}

/** The lease name for a file: <repo>/<path in repo>, where <repo> is the name
 * of the origin remote, so every clone and worktree of a repo names a file the
 * same way. Outside git, the absolute path. */
export const resourceFor = (file, cwd) => locate(file, cwd).resource;

/** The lease name for a file and the checkout it is in (<folder>@<host>). */
export function locate(file, cwd = process.cwd()) {
  const { resource, checkout } = fileLocation(file, cwd);
  return { resource, checkout };
}

export function callerLocation(files, cwd) {
  const locations = files.map(file => fileLocation(file, cwd));
  const { top, repo, remote } = locations[0];
  if (!top || !repo) return null;
  return { top, repo, repoID: remoteIdentity(remote), files: locations.filter(loc => loc.top === top && loc.repo === repo)
    .map(loc => loc.resource.slice(repo.length + 1)) };
}

function fileLocation(file, cwd = process.cwd()) {
  const abs = path.resolve(cwd, file);
  let dir = path.dirname(abs);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir); // Write may create folders
  const info = repoLocation(dir);
  const { top, repo, checkout, prefix } = info;
  if (!top) return { resource: posix(abs), checkout };
  // Without a remote, the main checkout's folder: a worktree's own folder is named after its task.
  // Git gives the folder's place in the repo itself, accounting for path aliases.
  return { resource: `${repo}/${prefix}${posix(path.relative(dir, abs))}`, checkout, top, repo, remote: info.remote };
}

/** Lease names use forward slashes on every OS. */
const posix = (p) => p.split(path.sep).join("/");

// shortcut: where a holder works travels at the end of its free-text intent as
// "[<checkout>]", and its herdr pane, T3 Code thread or Orca terminal as
// "[herdr …]" / "[t3 …]" / "[orca …]", until leases get a metadata field.
const tagged = (text, ...tags) => text + tags.filter(Boolean).map((t) => ` [${t}]`).join("");
const tagsOf = (intent = "") => [...(intent.match(/( \[[^\]]+\])+$/)?.[0] || "").matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
const WORKSPACE = /^(herdr|t3|orca) /; // tags naming where to wake an agent, not its checkout
const HOOK_META = /^(memro-branch|memro-files|memro-machine):/;
export const whereOf = (intent) => tagsOf(intent).find((t) => !WORKSPACE.test(t) && !HOOK_META.test(t)) || "";
const metadataOf = (intent = "", key) => tagsOf(intent).find((t) => t.startsWith(`${key}:`))?.slice(key.length + 1) || "";
export const machineOf = (intent = "") => metadataOf(intent, "memro-machine");
const branchOf = (intent = "") => { try { return decodeURIComponent(metadataOf(intent, "memro-branch")); } catch { return ""; } };
const filesOf = (intent = "") => metadataOf(intent, "memro-files").split(",").filter(Boolean).flatMap((x) => { try { return [decodeURIComponent(x)]; } catch { return []; } });
export const herdrOf = (intent) => tagsOf(intent).find((t) => t.startsWith("herdr ")) || "";
export const appOf = (intent) => tagsOf(intent).find((t) => /^(t3|orca) /.test(t)) || "";
export const untagged = (intent = "") => intent.replace(/( \[[^\]]+\])+$/, "");

export { discoverHerdr as herdrPaneForCodex } from "./workspace.js";

/** This pane inside herdr, as "herdr <session> <pane>@<host>", or "". */
export const herdrPane = (env = process.env) =>
  (env.HERDR_ENV === "1" && env.HERDR_PANE_ID ? `herdr ${env.HERDR_SESSION || "default"} ${env.HERDR_PANE_ID}@${os.hostname()}` : "");

export const herdrPaneForSession = (session, env = process.env, run = execFileSync) => {
  const workspace = detectWorkspace(session, env, run);
  return workspace.kind === "herdr" && workspace.verified ? `herdr ${env.HERDR_SESSION || "default"} ${workspace.id}@${os.hostname()}` : "";
};

/** This T3 Code thread, as "t3 <thread>@<host>", or "". T3 sets the id in its agents' environment. */
export const t3Thread = (env = process.env) => (env.T3CODE_THREAD_ID ? `t3 ${env.T3CODE_THREAD_ID}@${os.hostname()}` : "");

export { orcaTerminal } from "./workspace.js";

/** The saved key and API: $MEMRO_API_KEY / $MEMRO_API_URL, else memro connect's credentials. */
export function loadConfig(env = process.env) {
  const creds = readCredentials(path.join(memroHome(), ".memro", "credentials.json"), env.MEMRO_API_KEY ? false : undefined) || {};
  // `memro connect --offline` (#364): no account, everything stays on this machine.
  if (!env.MEMRO_API_KEY && creds.mode === "local") return { api: "", apiKey: "", localOnly: true };
  return accountConfig(creds, env);
}

// The session also goes in X-Session-Id, so each window has its own rate limit.
// What the local coordinator (memro-local.mjs, ADR 0038) answers; everything
// else (rules, search, memory) goes to the cloud.
const LOCAL_ROUTES = new Set(["/coordination/claim", "/coordination/release", "/coordination/handoff", "/coordination/active", "/coordination/events", "/coordination/conflicts/changed"]);
// Offline (no account), messages stay local too, and nothing else is sent anywhere.
const OFFLINE_ROUTES = new Set([...LOCAL_ROUTES, "/coordination/intent", "/coordination/message-receipts", "/search", "/memory"]);
const sessionRepoIDs = new Map();
const sessionRepoNames = new Map();
const LOCAL_SCRIPT = new URL(import.meta.url.endsWith("memro-hook.mjs") ? "./memro-local.mjs" : "./local.js", import.meta.url);
// A serialized warm worker must start each edit with fresh checkout and
// coordinator identity. Never report its own parent as the editing agent.
let hookParent = process.ppid;
export function prepareLocalHook(parent) {
  hookParent = Number.isSafeInteger(parent) && parent > 1 ? parent : 0;
  repoLocationCache.clear();
  sessionRepoIDs.clear();
  sessionRepoNames.clear();
  forgetLocalCoordinator();
}

// Prompt, status and inbox work start concurrently. Share discovery only
// while the same kind of verification is in flight, including on cold start.
const probes = new Map();
let localTarget; // this process's answer: { url, token }, or null for the cloud
export const forgetLocalCoordinator = () => { localTarget = undefined; }; // for tests

// On Windows a detached Node child can inherit Codex's pipe handles even
// with ignored stdio. Codex then waits for EOF until it kills the coordinator
// at the hook deadline. Start-Process launches it with independent handles.
export function windowsLaunchCode(err) {
  if (err?.killed || err?.code === "ETIMEDOUT") return "timeout";
  if (["ENOENT", "EACCES", "EPERM"].includes(err?.code)) return err.code;
  return Number.isInteger(err?.code) ? "exit-" + err.code : "unknown";
}

let windowsLaunch;
function startCoordinator(script) {
  if (process.platform !== "win32") {
    const child = spawn(process.execPath, [script], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return;
  }
  // Several requests can discover a cold coordinator in the same hook.
  // Pass paths as data, including when the user profile contains spaces.
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = `Start-Process -ErrorAction Stop -WindowStyle Hidden -FilePath $env:MEMRO_NODE_EXE -ArgumentList ('"' + $env:MEMRO_LOCAL_SCRIPT + '"')`;
  return windowsLaunch ??= new Promise((resolve) => {
    execFile(shell, ["-NoProfile", "-NonInteractive", "-Command", command], {
      // Don't keep the checkout or the hook installation directory locked.
      cwd: path.parse(script).root, timeout: 2000,
      env: { ...process.env, MEMRO_HOME: memroHome(), MEMRO_NODE_EXE: process.execPath, MEMRO_LOCAL_SCRIPT: script },
    }, (err) => {
      // Never log the command, environment, script paths or PowerShell output.
      if (err) log({ outcome: "coordinator-launch-failed", code: windowsLaunchCode(err) }, true);
      resolve(!err);
    });
  }).finally(() => { windowsLaunch = undefined; });
}

/** The local coordinator when `memro local on` enabled it, started on demand. */
async function localCoordinator(force = false) {
  // Offline (force), a miss is retried on the next call: there is no cloud to use instead.
  if (localTarget !== undefined && (localTarget || !force)) return localTarget;
  if (probes.has(force)) return probes.get(force);
  const probe = discoverCoordinator(force).finally(() => probes.delete(force));
  probes.set(force, probe);
  return probe;
}

async function discoverCoordinator(force) {
  const transport = force ? (await import("./loopback.js")).loopback : fetch;
  const settingsFile = path.join(memroHome(), ".memro", "local.json");
  const settings = () => { try { return JSON.parse(fs.readFileSync(settingsFile, "utf8")); } catch { return {}; } };
  let local = settings();
  // Existing connects predate local-first defaults. Migrate once on the first
  // hook run; an explicit local off remains an opt-out.
  if (!Object.hasOwn(local, "enabled")) {
    local = { ...local, enabled: true };
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(local, null, 2) + "\n", { mode: 0o600 });
    process.stderr.write("Memro local-first sync is on by default; run npx memro-cli local off to opt out.\n");
  }
  if (!local.enabled && !force) return (localTarget = null);
  const reach = async () => {
    const { port, token, pid } = settings();
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) return null;
    const nonce = randomBytes(16).toString("hex");
    const res = await transport(`http://127.0.0.1:${port}/health?nonce=${nonce}`, { redirect: "error", signal: AbortSignal.timeout(force ? 1000 : 150) }).catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) : null;
    return body && coordinatorProven(body, token, nonce, pid) ? { url: `http://127.0.0.1:${port}`, token, transport } : null;
  };
  let t = await reach();
  if (!t) {
    let windowsStarted = false;
    try {
      const script = fileURLToPath(LOCAL_SCRIPT);
      // Another CLI may still be replacing the installed modules. Let that
      // install finish before starting the coordinator from its new runtime.
      if (!installingHooks(path.dirname(script))) windowsStarted = await startCoordinator(script);
    } catch (err) {
      if (process.platform === "win32") log({ outcome: "coordinator-launch-failed", code: windowsLaunchCode(err) }, true);
    }
    // shortcut: if it doesn't come up quickly this call goes to the cloud, so
    // claims made meanwhile live in two places until both expire.
    // Start-Process returns before Node has opened the local store.
    const readyBy = performance.now() + (windowsStarted ? 1000 : 200);
    do {
      await new Promise((done) => setTimeout(done, 100));
      t = await reach();
    } while (!t && performance.now() < readyBy);
    if (!t && windowsStarted) log({ outcome: "coordinator-readiness-timeout" }, true);
  }
  return (localTarget = t);
}

async function call(cfg, route, json, session = json?.session_id, timeoutMs = TIMEOUT_MS, method = json ? "POST" : "GET") {
  if (cfg?.localOnly) {
    // Never fall back to the network: unserved routes fail like being offline.
    const local = OFFLINE_ROUTES.has(route.split("?")[0]) ? await localCoordinator(true) : null;
    if (!local) throw Object.assign(new Error(`${route}: offline`), { status: 0 });
    const res = await coordinatorFetch(local.url + route, {
      method,
      headers: { Authorization: `Bearer ${local.token}`, ...(json ? { "Content-Type": "application/json; charset=utf-8" } : {}), ...(session ? { "X-Session-Id": session } : {}) },
      body: json ? JSON.stringify(json) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    }, route, json, local.transport);
    return hookReply(res, route, json, true);
  }
  const local = LOCAL_ROUTES.has(route) ? await localCoordinator() : null;
  const repoID = route.startsWith("/coordination/") ? sessionRepoIDs.get(session) || "" : "";
  let scopedRoute = route;
  let scopedJSON = json;
  if (repoID && route.startsWith("/coordination/active") && !/[?&]repo_id=/.test(route)) {
    scopedRoute += (route.includes("?") ? "&" : "?") + "repo_id=" + encodeURIComponent(repoID);
  }
  // A receipt carries the warning's original scope, even when the hook is
  // now running inside a different project.
  if (repoID && json && route.startsWith("/coordination/") && !json.repo_id && !["/coordination/warning-receipts", "/coordination/message-receipts"].includes(route)) {
    scopedJSON = { ...json, repo_id: repoID, repo_name: sessionRepoNames.get(session) || "" };
    if (Array.isArray(json.events)) scopedJSON.events = json.events.map((event) => event.repo_id ? event : { ...event, repo_id: repoID });
  }
  const options = {
    method,
    headers: {
      Authorization: `Bearer ${local ? local.token : cfg.apiKey}`,
      ...(json ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      ...(session ? { "X-Session-Id": session } : {}),
    },
    body: scopedJSON ? JSON.stringify(scopedJSON) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  };
  let res;
  if (!local) res = await fetch(cfg.api + scopedRoute, options);
  else {
    const send = () => coordinatorFetch(local.url + scopedRoute, options, route, scopedJSON);
    try { res = await send(); }
    catch (err) {
      // A transient dropped read may be repeated. Never replay a mutation.
      if (method !== "GET" || err instanceof CoordinatorError) throw err;
      await new Promise(done => setTimeout(done, 25));
      res = await send();
    }
  }
  return hookReply(res, route, scopedJSON, !!local);
}

async function hookReply(res, route, json, local) {
  if (!res.ok) throw Object.assign(new Error(`${route}: ${res.status}`), { status: res.status });
  if (local && json && ["/coordination/claim", "/coordination/release", "/coordination/handoff"].includes(route)) {
    const receipt = checkReceipt(route, json, await res.json().catch(() => null));
    // Only the local coordinator uses holder for display. Cloud responses
    // carry an agent ID, and older local versions sent the literal "local".
    if (route === "/coordination/claim" && !receipt.granted && typeof receipt.holder === "string" && receipt.holder !== "local") {
      // The label alone cannot distinguish two windows of the same tool.
      const name = oneLine(receipt.holder);
      receipt.display = receipt.holder_session ? name + " (" + oneLine(receipt.holder_session) + ")" : name;
    }
    return receipt;
  }
  return res.status === 204 ? null : res.json();
}

// The window's current task, kept beside the hook so Stop and Notification
// statuses still say what the agent was doing.
const taskFile = (session) => path.join(memroHome(), ".memro", "hooks", `task-${session.replace(/[^\w-]/g, "_")}.txt`);
const readTask = (session) => { try { return fs.readFileSync(taskFile(session), "utf8"); } catch { return ""; } };
const overlapsFile = (session) => path.join(memroHome(), ".memro", "hooks", `overlaps-${session.replace(/[^\w-]/g, "_")}.json`);
const resolutionFile = (session) => path.join(memroHome(), ".memro", "hooks", `resolution-${session.replace(/[^\w-]/g, "_")}.json`);
const readOverlaps = (session) => { try { return JSON.parse(fs.readFileSync(overlapsFile(session), "utf8")); } catch { return []; } };
function writeOverlaps(session, entries) {
  try { fs.mkdirSync(path.dirname(overlapsFile(session)), { recursive: true }); fs.writeFileSync(overlapsFile(session), JSON.stringify(entries.slice(-100)), { mode: 0o600 }); } catch { /* best effort */ }
}
function trackOverlap(session, cwd, other, otherBranch, resource) {
  const branch = branchAt(cwd);
  const checkout = checkoutOf(cwd);
  if (!branch || !other || !resource) return;
  const overlaps = readOverlaps(session);
  if (overlaps.some((x) => x.checkout === checkout && x.branch === branch && x.other === other && x.resource === resource)) return;
  writeOverlaps(session, [...overlaps, { checkout, branch, other, otherBranch, resource, at: Date.now() }]);
}
const readResolution = (session) => { try { return JSON.parse(fs.readFileSync(resolutionFile(session), "utf8")); } catch { return null; } };
function writeResolution(session, state) {
  try {
    if (!state) fs.rmSync(resolutionFile(session), { force: true });
    else { fs.mkdirSync(path.dirname(resolutionFile(session)), { recursive: true }); fs.writeFileSync(resolutionFile(session), JSON.stringify(state), { mode: 0o600 }); }
  } catch { /* best effort */ }
}
function writeTask(session, task) {
  try {
    fs.mkdirSync(path.dirname(taskFile(session)), { recursive: true });
    fs.writeFileSync(taskFile(session), task);
  } catch { /* the status just won't name the task */ }
}

export async function reportWorkerQuota(cfg, session, tool, quota, { machine = os.hostname(), call: callAPI = call } = {}) {
  if (tool !== "codex" || !Number.isFinite(quota?.used_percent)) return null;
  const { workers = [] } = await callAPI(cfg, "/coordination/workers", undefined, session, INBOX_TIMEOUT_MS);
  const worker = workers.find((item) => item.machine === machine && item.tools?.some((entry) => entry.kind === "codex"));
  if (!worker) return null;
  return callAPI(cfg, "/coordination/workers/budget", {
    worker_id: worker.worker_id, machine, session, tool: "codex", slots_free: worker.slots_free,
    remaining_quota_percent: Math.max(0, Math.min(100, 100 - quota.used_percent)),
  }, session, INBOX_TIMEOUT_MS);
}

/** Report this window's status as a lease on agents/<session>. */
async function postStatus(cfg, session, state, repo, task, cwd, tool = "claude-code", details = {}) {
  const now = Date.now();
  const previous = readState(session);
  const event_at_ms = details.eventAt ?? now;
  if (staleStatus(previous, { event_at_ms, state })) return;
  const stateSince = previous.state === state && previous.state_since ? previous.state_since : new Date(now).toISOString();
  let shareIntents = true;
  let localEnabled = true;
  try {
    const prefs = JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", "local.json"), "utf8"));
    shareIntents = prefs.share_intents !== false;
    localEnabled = prefs.enabled !== false;
  } catch (err) {
    // A missing settings file uses the default. An unreadable file can
    // contain an opt-out, so withhold activity until it is readable again.
    shareIntents = err.code === "ENOENT";
  }
  const paneCwd = cwd;
  const roots = (details.roots || previous.active_roots || []).filter((root) => fs.existsSync(path.join(root, ".git")));
  if (roots.length) cwd = roots[0];
  const statusCwd = path.resolve(cwd || process.cwd());
  const sameRoot = previous.git_status_cwd === statusCwd;
  // Branch, commit and changed-file data can lag by up to 30s (the board
  // accuracy limit); `now` and tool state still update within ten seconds.
  const gitFresh = sameRoot && !details.switched && now - Number(previous.git_status_at || 0) < 30_000;
  const changedStale = !gitFresh || now - Number(previous.changed_files_at || 0) >= 30_000;
  const fastEvent = details.fastEvent === true;
  // A hook process starts for every event. Persist the last content-free diff
  // snapshot per session, and share a short-lived local Git snapshot across
  // sessions in this checkout.
  const headProbe = gitFresh ? previous.head_commit || "" : gitAsync(cwd, "rev-parse", "HEAD");
  const [branchResult, headResult, commitResult, snapshot] = await Promise.all([
    gitFresh ? previous.branch || "" : gitAsync(cwd, "rev-parse", "--abbrev-ref", "HEAD"),
    headProbe,
    gitFresh ? Number(previous.commit_count || 0) : sameRoot && previous.start_commit
      ? gitAsync(cwd, "rev-list", "--count", `${previous.start_commit}..HEAD`).then(Number) : 0,
    changedStale ? changedSnapshotAsync(cwd, headProbe, details.switched)
      : { files: previous.checkout_files || previous.changed_files || [], committed: previous.checkout_committed, mergeBase: previous.symbol_merge_base },
  ]);
  const branch = String(branchResult).slice(0, 120);
  const head = headResult;
  const startCommit = (sameRoot && previous.start_commit) || head;
  const baseCommit = (sameRoot && previous.base_commit) || head;
  const commits = Number(commitResult || 0);
  const repoName = (sameRoot && previous.repo) || (!roots.length && repo) || await repoOfAsync(cwd);
  const checkout = sameRoot ? previous.checkout || "" : fastEvent ? await checkoutOfAsync(cwd) : checkoutOf(cwd);
  const repoId = shareIntents ? (sameRoot ? previous.repo_id || "" : fastEvent ? "" : repoIdentity(cwd)) : "";
  sessionRepoIDs.set(session, repoId);
  sessionRepoNames.set(session, repoName);
  const committed = new Set(snapshot.committed);
  const changed = ownChanges(snapshot.files, session, checkout, snapshot.mergeBase)
    .map(file => committed.has(file.path) ? { ...file, committed: true } : file);
  const symbols = symbolStatus({ cwd: statusCwd, mergeBase: snapshot.mergeBase, head, shared: shareIntents,
    start: state === "working" ? undefined : null });
  const changedAt = changedStale ? now : Number(previous.changed_files_at || 0);
  const tests = details.test || previous.test || { command: "", ok: null, at: "" };
  // The board shows one window. Local pickup needs both after the first reset.
  const quotaWindows = details.quotaWindows || previous.quota_windows;
  const quota = quotaWindows?.[0] || previous.quota || null;
  const quotaReportDue = tool === "codex" && Number.isFinite(quota?.used_percent) &&
    (quota.used_percent !== previous.quota?.used_percent || now - Number(previous.quota_reported_at || 0) >= 60_000);
  // Old prs caches mixed arbitrary tool output with real mutations.
  const prs = previous.owned_prs || [];
  delete previous.prs;
  let herdrFallback = previous.herdr_fallback || null;
  let workspace = details.workspaceFor?.(session, paneCwd);
  if (!workspace) {
    // Let the other adapters verify their own environment first. Resolve
    // Herdr once, using the disk cache across short-lived hook processes.
    const { HERDR_ENV, ...otherEnv } = process.env;
    workspace = detectWorkspace(session, otherEnv, execFileSync, paneCwd);
    if (!workspace?.verified) {
      const resolved = discoverHerdr(session, paneCwd, {
        cached: herdrFallback, parent: hookParent,
        onUnavailable() {
          try {
            appendLog(path.join(memroHome(), ".memro", "hooks", "log.jsonl"),
              JSON.stringify({ t: new Date().toISOString(), tool, outcome: "herdr-unavailable" }) + "\n");
          } catch { /* local diagnostics are best effort */ }
        },
      });
      herdrFallback = resolved.cache;
      if (resolved.workspace.verified) workspace = resolved.workspace;
      else if (HERDR_ENV === "1" && workspace.kind === "unknown") workspace = { kind: "herdr", id: null, verified: false };
    }
  }
  const conflicts = sameRoot ? previous.conflicts || [] : [];
  const waitingReason = state === "waiting_for_you" ? (details.waiting_reason || previous.waiting_reason || "question")
    : (state === "working" && conflicts.length ? "conflict" : null);
  const parentSession = herdrParentSession(session, workspace);
  // A pending permission prompt stays on the card until the agent moves on.
  const pending = details.approval !== undefined ? details.approval
    : state === "waiting_for_you" && previous.request_id ? previous : null;
  const { request_id, action_digest, approval } = shareIntents && pending || {};
  const status = {
    v: 1, state, event_at_ms, state_since: stateSince, waiting_reason: waitingReason,
    ...(shareIntents ? taskContext() : {}),
    ...(parentSession ? { parent_session: parentSession } : {}),
    tool, machine: os.hostname(), hook: readHookVersion(), platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux",
    repo: repoName, branch, checkout, workspace, task: String(task || "").slice(0, 200),
    now: String(details.now || (details.newPrompt ? "" : previous.now) || "").slice(0, 140),
    now_at: details.now ? new Date(now).toISOString() : (details.newPrompt ? "" : previous.now_at || ""),
    results: { commits, files_changed: snapshot.error ? null : changed.length, prs, tests },
    ...(snapshot.error ? { git_error: redactTask(snapshot.error) } : {}),
    conflicts,
    other_checkouts: roots.slice(1).map((root) => posix(root) + "@" + os.hostname()),
    summary: String(details.summary || (details.newPrompt || task !== previous.task ? "" : previous.summary) || "").slice(0, 400),
    ...(shareIntents ? { changed_files: changed, ...symbols } : {}),
    ...(request_id ? { request_id, action_digest, approval } : {}),
    ...(quota ? { quota } : {}),
  };
  if (previous.last_pr) {
    status.results.last_pr = previous.last_pr;
    if (previous.last_pr.id !== previous.status?.results?.last_pr?.id) {
      status.now = ("PR " + previous.last_pr.action + " " + previous.last_pr.url).slice(0, 140);
      status.now_at = new Date(now).toISOString();
    }
  }
  const safeStatus = shareIntents ? status : { v: 1, state, event_at_ms, state_since: stateSince, tool,
    machine: status.machine, platform: status.platform, hook: status.hook, ...(quota ? { quota } : {}),
    ...(parentSession ? { parent_session: parentSession } : {}) };
  const files = [];
  // Legacy readers treat every tagged path as an active edit.
  const legacyFiles = shareIntents ? changed.filter(file => !file.committed).map(file => file.path) : [];
  for (const file of legacyFiles.slice(0, 60)) {
    const encoded = encodeURIComponent(file);
    if (files.length >= 40 || files.join(",").length + encoded.length > 1400) break;
    files.push(encoded);
  }
  const legacyState = state === "waiting_for_you" ? "waiting for you" : state;
  const legacyTask = String(task || "").slice(0, 200);
  const label = tagged(legacyState + (shareIntents ? " \u00b7 " + repoName + (legacyTask ? " \u2014 " + legacyTask : "") : ""),
    shareIntents && checkout, shareIntents && "memro-branch:" + encodeURIComponent(branch),
    shareIntents && "memro-files:" + files.join(","), shareIntents && workspaceTag(workspace));
  // A newer stop may have finished while Git or workspace probes were running.
  if (staleStatus(readState(session), status)) return;
  writeState(session, { ...previous, ...status, request_id, action_digest, approval, session, status: safeStatus, status_pending: true, status_failed: false, at: now, state_since: stateSince,
    ...(quotaReportDue ? { quota_reported_at: now } : {}),
    active_roots: roots, herdr_fallback: herdrFallback,
    start_commit: startCommit, base_commit: baseCommit, head_commit: head, commit_count: commits,
    git_status_cwd: statusCwd, git_status_at: gitFresh ? previous.git_status_at : now, repo_id: repoId,
    checkout_files: snapshot.files, checkout_committed: snapshot.committed, changed_files: changed, changed_files_at: snapshot.error ? 0 : changedAt, changed_files_cwd: statusCwd, symbol_merge_base: snapshot.mergeBase,
    test: tests, quota, quota_windows: quotaWindows, ...(details.summary ? { summary: String(details.summary).slice(0, 400) } : {}) });
  // A process killed during the request cannot run a catch handler.
  // Only clear the retry flag once this exact status was acknowledged.
  let failed = true;
  try {
    const result = await call(cfg, "/coordination/claim", {
      resource: "agents/" + session, session_id: session, parent_session: parentSession, repo_id: repoId,
      intent: label, status: safeStatus, ...(localEnabled ? { hook_parent_pid: hookParent } : {}), ttl_seconds: STATUS_TTL,
      ...taskContext(),
    });
    if (result?.granted === false) throw new Error("Status lease refused");
    failed = false;
    if (quotaReportDue) reports.push(reportWorkerQuota(cfg, session, tool, quota).catch(() => {}));
    return result;
  } finally {
    const current = readState(session);
    if (current.at === now && current.event_at_ms === event_at_ms) {
      writeState(session, { ...current, status_pending: false, status_failed: failed });
    }
  }
}

// MEMRO_PARENT_SESSION is a per-child launcher contract; do not export it
// globally. Ignore it when it names this session. In Herdr, a child can
// inherit its pane ID; link it to the already-published primary session in
// that verified pane. A pane's primary agent never parents itself.
export function herdrParentSession(session, workspace, env = process.env) {
  const explicit = String(env.MEMRO_PARENT_SESSION || "").trim().slice(0, 160);
  if (explicit) return explicit === session ? "" : explicit;
  if (workspace?.kind === "herdr" && workspace.verified) return "";
  const pane = env.HERDR_ENV === "1" ? String(env.HERDR_PANE_ID || "") : "";
  if (!pane) return "";
  let files = [];
  try { files = fs.readdirSync(path.dirname(stateFile(session))).filter((name) => /^state-.*\.json$/.test(name)); }
  catch { return ""; }
  const now = Date.now();
  for (const name of files) {
    try {
      const candidate = JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile(session)), name), "utf8"));
      if (!candidate.session || candidate.session === session || candidate.workspace?.kind !== "herdr" ||
          candidate.workspace.id !== pane || candidate.workspace.verified !== true ||
          !["working", "idle", "waiting_for_you"].includes(candidate.state) || now - Number(candidate.at || 0) > 2 * 60 * 60 * 1000) continue;
      return String(candidate.session).slice(0, 160);
    } catch { /* another hook may be writing its state */ }
  }
  return "";
}

// Agents took "shop/src/cart.js" for a different file than their src/cart.js.
const NAMES = "(Memro names files <repo>/<path in repo>, the same in every clone and worktree: it is the file in your checkout too.)";

/** The original goal's first line, bounded for the board. */
export const taskOf = (prompt = "") => {
  const line = String(prompt).split("\n").find((l) => l.trim()) || "";
  const t = redactTask(line.replace(/\s+/g, " ").trim());
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
};

// The detail view reads message activity. The board only gets a short summary.
const REPLY_LIMIT = 20_000;
const TRUNCATED = "…truncated";
function activityText({ kind, text }) {
  const clean = redactTask(String(text));
  if (kind !== "message") return clean.slice(0, 2000);
  if (clean.length <= REPLY_LIMIT) return clean;
  const chars = Array.from(clean);
  return chars.length <= REPLY_LIMIT ? clean : chars.slice(0, REPLY_LIMIT - TRUNCATED.length).join("") + TRUNCATED;
}

// A 403 pauses activity for ten minutes. The settings check below also
// prevents transmitting a full reply just to discover sharing is off.
const activityOffFile = () => path.join(process.env.MEMRO_HOOKS_DIR || path.join(memroHome(), ".memro", "hooks"), "activity-off");
export async function shareActivity(cfg, session, lines, request = call) {
  if (!cfg || cfg.localOnly) return;
  lines = lines.filter(l => l.text);
  if (!lines.length || !sharesIntents()) return;
  try { if (Date.now() - fs.statSync(activityOffFile()).mtimeMs < 600_000) return; } catch { /* no pause */ }
  try {
    if (lines.some(l => l.kind === "message")) {
      const settings = await request(cfg, "/coordination/settings", undefined, session);
      if (settings?.share_activity !== true) return;
    }
    const activity = lines.map(l => ({ session, kind: l.kind, text: activityText(l), ...taskContext() }));
    await request(cfg, "/coordination/activity", { activity }, session);
  } catch (err) {
    if (err.status !== 403) return; // offline or slow: the board still shows the step
    try { fs.mkdirSync(path.dirname(activityOffFile()), { recursive: true }); fs.writeFileSync(activityOffFile(), ""); } catch { /* retry next event */ }
  }
}

/** text, or "" when this session already shared it: the agent's newest message
 * is read after every tool call and again at Stop, and should show once. */
function sayOnce(session, text) {
  text = String(text || "");
  return text.trim() && firstSighting(session, `said ${createHash("sha256").update(text).digest("hex").slice(0, 16)}`) ? text : "";
}

/** The agent's newest message to the user, from its transcript. */
const toolQuota = (input, tool) => tool === "codex" ? codexWindows(input.transcript_path || input.rollout_path || input.session_log_path) : null;
const transcriptText = (input, tool) => lastAssistantText(input.transcript_path || input.rollout_path || input.session_log_path, tool);

/** One line for a tool call: what it ran, edited, read or searched. Never its output. */
function activityStep(input, tool) {
  const t = asObject(input.tool_input);
  const name = String(input.tool_name || "");
  const line = (text) => redactTask(text.replace(/\s+/g, " ").trim()).slice(0, 140);
  const files = TOOLS[tool]?.files?.(input) || [];
  if (files[0]) return line(`Editing ${posix(String(files[0]))}`);
  const command = commandOf(input);
  if (typeof command === "string" && command.trim()) return line(`Running ${command}`);
  const file = t.file_path || t.notebook_path || t.target_file || t.path;
  if (/^(Read|read_file|view)$/i.test(name) && file) return line(`Reading ${posix(String(file))}`);
  if (/^(Grep|Glob|search|grep_search|file_search|codebase_search)$/i.test(name)) return line(`Searching ${t.pattern || t.query || ""}${t.path ? ` in ${posix(String(t.path))}` : ""}`);
  if (/^WebSearch$/i.test(name)) return line(`Searching the web: ${t.query || ""}`);
  if (/^WebFetch$/i.test(name)) return line(`Reading ${t.url || "a web page"}`);
  if (/^(Task|Agent)$/i.test(name)) return line(`Starting a subagent: ${t.description || t.subagent_type || ""}`);
  if (/^TodoWrite$/i.test(name)) return line("Updating its task list");
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return line(`Using ${mcp[1]}: ${mcp[2].replace(/_/g, " ")}`);
  if (file) return line(`${name || "Using"} ${posix(String(file))}`);
  return name ? line(`Using ${name}`) : "";
}

function commandOf(input) {
  const args = asObject(input.tool_input) || {};
  return coordination.shellCommand({ tool_name: input.tool_name,
    tool_input: args.cmd && !args.command ? { ...args, command: args.cmd } : args });
}

// Only the program a command runs counts, not words in its arguments (#491):
// `memro plan a.dart test/b.dart`, `rg "flutter test"` and `cat vitest.md` are not tests.
const TEST_PROGRAM = /^(?:node(?:\.exe)?(?:\s+(?:--import|--require|-r|--loader|--experimental-loader|--env-file)\s+\S+|\s+-[^\s]+)*?\s+--test\b|(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test\b|(?:go|cargo|dart|flutter|deno|mvn|mvnw|gradle|gradlew|swift)(?:\.\w+)?\s+test\b|pytest\b|py\.test\b|python[\d.]*(?:\.exe)?\s+-m\s+pytest\b|jest\b|vitest\b|playwright\s+test\b)/i;
// What runs a program without being it: variables, wrappers with their options
// (`timeout --signal=TERM 60`, `nice -n 5`, `npx --no-install`), shell keywords.
const RUNS_PROGRAM = /^(?:\w+=\S*\s+|(?:env|time|command|exec|xvfb-run|npx|bunx|pnpm\s+(?:exec|dlx)|yarn\s+(?:exec|dlx)|uv\s+run|poetry\s+run|pipenv\s+run)(?:\s+-[^\s]+)*\s+|nice(?:\s+-n\s+\S+|\s+-[^\s]+)*\s+|timeout(?:\s+-[^\s]+)*\s+\S+\s+|(?:then|do|else|elif|!)\s+|[({]\s*)/i;
export function isTestCommand(command = "") {
  // Quoted text is one word: a quoted program path still names the program,
  // and separators or test words inside quoted arguments count for nothing.
  const plain = String(command).replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_q, a, b) => (a ?? b).replace(/[\s;&|]+/g, ""));
  return plain.split(/&&|\|\||[;&|\n]/).some((part) => {
    let program = part.trim();
    for (let next = program.replace(RUNS_PROGRAM, ""); next !== program; next = program.replace(RUNS_PROGRAM, "")) program = next;
    return TEST_PROGRAM.test(program.replace(/^\S*[\\/](?=\S)/, "")); // ./node_modules/.bin/vitest is vitest
  });
}

/** Whether the exit code of a shell command is that of its tests. In `npm test | tail`,
 * `npm test; git status` or `npm test || true` it is another command's. */
export function testsDecideExit(command = "", failed = false) {
  // Separators inside quotes are text; a line ending in \ continues; 2>&1 and &> aren't separators.
  const plain = String(command).replace(/\\\r?\n/g, "  ")
    .replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'/g, (quoted) => quoted.replace(/[;&|\n#]/g, " "))
    .replace(/(^|\s)#[^\n]*/g, "$1").replace(/[<>]&|&>/g, "  ");
  const parts = plain.split(/(&&|\|\||\|&|[;\n|&])/);
  if (failed) {
    // Expansion (including nounset) and redirection can fail before
    // the runner starts. Only attribute failures to literal invocations.
    if (/[$`<>]/.test(command)) return false;
    // Only a test can fail after simple shell option setup with an
    // optional failure-only exit. Other commands can fail independently.
    const simple = plain.trim().replace(/;\s*$/, "")
      .replace(/^(?:set\s+-[eu]+\s*[;\n]\s*)+/, "")
      .replace(/\s*\|\|\s*exit\s+(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/, "");
    if (/[;&|\n]/.test(simple) || !isTestCommand(simple)) return false;
  }
  let pipefail = false, stopsOnError = false;
  const nothingAfter = (i) => parts.slice(i).every((part, n) => n % 2 || !part.trim());
  for (let i = 0; i < parts.length; i += 2) {
    // Only preceding set commands affect this run. A later set cannot
    // recover a failed test hidden by an earlier pipeline.
    const option = parts[i].trim().match(/^set\s+([-+])(\w+)(?:\s+(\w+))?/);
    if (option) {
      if (["&&", "||", "|", "|&"].includes(parts[i - 1])) return false;
      if (option[2].includes("e")) stopsOnError = option[1] === "-";
      if (option[2].includes("o") && option[3] === "pipefail") pipefail = option[1] === "-";
    }
    if (!isTestCommand(parts[i])) continue;
    // A negation inverts the result; an OR list can skip the test entirely.
    if (/^\s*\(*\s*!\s/.test(parts[i]) || parts[i - 1] === "||") return false;
    // Either side of a conditional chain can reach a later successful command.
    const exitsOnFailure = stopsOnError && parts[i + 1] !== "&&" && parts[i - 1] !== "&&";
    for (let op = i + 1; op < parts.length; op += 2) {
      const by = parts[op].trim();
      if (by === "&&" || (by.startsWith("|") && by !== "||" && pipefail)) continue;
      if (by === "||" && /^\s*exit\s+[1-9]/.test(parts[op + 1])) continue;
      if (by !== "&" && by !== "||" && !by.startsWith("|") && (nothingAfter(op + 1) || exitsOnFailure)) continue;
      return false;
    }
  }
  return true;
}

function testStatus(input, previous) {
  const raw = commandOf(input);
  const command = raw.replace(/\s+/g, " ").trim();
  const isTest = isTestCommand(raw); // newlines separate commands: keep them for detection
  const old = previous.test || { command: "", ok: null, at: "" };
  if (!isTest) return old;
  const response = input.tool_response ?? input.tool_result ?? input.output;
  const result = asObject(response) || {};
  const code = input.exit_code ?? input.exitCode ?? result.exit_code ?? result.exitCode
    ?? (typeof response === "string" ? response.match(/^Process exited with code (-?\d+)/m)?.[1] : undefined);
  const failed = input.is_error === true || input.error != null || result.is_error === true
    || result.success === false || (code != null && Number(code) !== 0);
  const pending = result.session_id != null && code == null;
  const passed = input.hook_event_name === "PostToolUse" && !pending && !input.result_unknown && testsDecideExit(raw, failed) ? !failed : null;
  return { command: redactTask(command).slice(0, 120), ok: passed, at: new Date().toISOString() };
}

function exposedTaskOf(input) {
  const value = input.plan ?? input.last_step ?? input.tool_input?.plan ?? input.tool_input?.last_step;
  if (typeof value === "string") return taskOf(value);
  if (Array.isArray(value)) {
    const step = value.find((item) => item?.status === "in_progress") || value.at(-1);
    return taskOf(step?.step || step?.title || step?.content || "");
  }
  if (value && typeof value === "object") return taskOf(value.step || value.title || value.content || value.text || "");
  return "";
}

// Status is an existing shared field, so keep it short and redact common
// credentials before a prompt-derived task label is sent to the board.
export function redactTask(text = "") {
  return String(text).replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|memro_sk_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, "$1[redacted]")
    // GITHUB_TOKEN=…, DB_PASSWORD: …, --password=… or --password …
    .replace(/(--?[\w-]*(?:api[_-]?key|token|passw(?:or)?d|secret))(?:=|\s+)[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\b(\w*(?:api[_-]?key|token|passw(?:or)?d|secret)\w*)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}

function waitingReason(input) {
  if (input.hook_event_name === "PermissionRequest") {
    const args = asObject(input.tool_input);
    return taskOf(first(args.description, input.message, args.justification))
      || activityStep(input, "codex") || "approval";
  }
  const text = `${input.notification_type || ""} ${input.message || ""}`.toLowerCase();
  if (/spend|budget|limit reached|usage cap/.test(text)) return "spend_cap";
  if (/conflict|overlap|another agent/.test(text)) return "conflict";
  if (/permission|approval|allow|deny/.test(text)) return "approval";
  return "question";
}

const lastMessageOf = (input, tool) => input.last_assistant_message || transcriptText(input, tool);
const boardSummary = text => redactTask(text).slice(0, 400);

const branchAt = (cwd) => git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
const defaultBranchRef = (cwd) => git(cwd, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
  || ["origin/main", "main", "origin/master", "master"].find((b) => git(cwd, "rev-parse", "--verify", b)) || "origin/main";
/** The repo a folder belongs to, as lease names start with it ("memro"), or
 * the folder itself outside git. */
export const repoOf = (cwd = process.cwd()) => {
  const { resource } = locate(path.join(cwd, "_"), cwd);
  const folder = posix(path.resolve(cwd));
  return resource.startsWith(folder) ? folder : resource.split("/")[0];
};

/** Stable opaque identity shared by clones of one Git remote, independent of
 * checkout path and remote credentials. Repositories without a remote remain
 * local-only for adaptive sync. */
export function repoIdentity(cwd = process.cwd()) {
  return remoteIdentity(git(cwd, "remote", "get-url", "origin"));
}

function remoteIdentity(remote) {
  if (!remote) return "";
  let host = "", repoPath = "";
  try {
    if (/^[^/]+@[^:]+:.+/.test(remote)) {
      const match = remote.match(/^[^@]+@([^:]+):(.+)$/);
      host = match?.[1] || "";
      repoPath = match?.[2] || "";
    } else {
      const parsed = new URL(remote);
      if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return "";
      host = parsed.hostname;
      repoPath = parsed.pathname;
    }
  } catch { return ""; }
  repoPath = repoPath.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
  if (!host || !repoPath || repoPath.split("/").length < 2) return "";
  return createHash("sha256").update(host.toLowerCase() + "/" + repoPath).digest("hex");
}

/** The final path segment of the origin repo, matching `<repo>/<path>` claims. */
export function repoName(cwd = process.cwd()) {
  return nameFromOrigin(git(cwd, "remote", "get-url", "origin"), () => repoOf(cwd));
}

function nameFromOrigin(remote, fallback) {
  if (!remote) return path.basename(fallback()).toLowerCase();
  try {
    let repoPath = "";
    if (/^[^/]+@[^:]+:.+/.test(remote)) {
      repoPath = remote.match(/^[^@]+@[^:]+:(.+)$/)?.[1] || "";
    } else {
      const parsed = new URL(remote);
      if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return path.basename(fallback()).toLowerCase();
      repoPath = parsed.pathname;
    }
    const name = repoPath.replace(/^\/+|\/+$/g, "").split("/").at(-1)?.replace(/\.git$/i, "").toLowerCase();
    return name || path.basename(fallback()).toLowerCase();
  } catch {
    return path.basename(fallback()).toLowerCase();
  }
}

const readProjectFile = (dir) => { try { return fs.readFileSync(path.join(dir, ".memro", "project"), "utf8").trim(); } catch { return ""; } };

// Exclusive creation alone exposes an empty marker before the first write.
// Publish a complete file without replacing an ID another agent just chose.
function createProjectMarker(marker, id, digest) {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  const tmp = marker + "." + randomUUID();
  const fd = fs.openSync(tmp, "wx");
  try {
    try { fs.writeFileSync(fd, id + "\n"); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, marker); }
    catch (err) {
      if (!["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"].includes(err.code)) throw err;
      // Without hard links, a reader of the empty marker uses the same
      // fallback ID that we are about to persist.
      fs.writeFileSync(marker, digest + "\n", { flag: "wx" });
    }
  } finally { fs.unlinkSync(tmp); }
}

// Git resolves aliases in --show-toplevel. Birth time distinguishes a
// replacement repository created in the same folder.
function checkoutDigest(top) {
  let born = "";
  try { born = fs.statSync(path.join(top, ".git")).birthtimeMs; } catch { /* unusual Git layout */ }
  return createHash("sha256").update(JSON.stringify([top, born])).digest("hex");
}

// The primary checkout and linked worktrees can all be used before anyone
// commits .memro/project. Publish one choice in the user's private state,
// never write a marker in another checkout or inside Git's own directory.
function worktreeProject(top, root) {
  const common = git(top, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!path.isAbsolute(common) || path.basename(common) !== ".git") return "";
  const primary = path.dirname(common);
  const key = checkoutDigest(primary);
  const shared = path.join(root, "worktrees", key);
  const linked = path.resolve(primary) !== path.resolve(top);
  if (!fs.existsSync(shared) && !fs.existsSync(path.join(common, "worktrees"))) return "";
  if (linked) {
    // Only inspect a regular marker in the primary checkout. Don't follow
    // links or import arbitrary file contents as the new project's scope.
    try {
      const dir = path.join(primary, ".memro"), file = path.join(dir, "project");
      const stat = fs.lstatSync(dir).isDirectory() && fs.lstatSync(file);
      if (stat && stat.isFile() && stat.size <= 256) {
        const id = readProjectFile(primary);
        if (/^[a-zA-Z0-9_.:-]{1,200}$/.test(id) && !/^memro_sk_/i.test(id)) return id;
      }
    } catch { /* no readable primary marker */ }
  }
  if (fs.existsSync(path.join(root, key))) return key;
  if (!fs.existsSync(shared)) {
    try { createProjectMarker(shared, randomUUID(), key); }
    catch { /* another worktree won, or private state is read-only */ }
  }
  try { return fs.readFileSync(shared, "utf8").trim() || key; }
  catch { return key; }
}

/** The project a memory call in `cwd` belongs to (ADR 0044), first match wins:
 * 1. a `.memro/project` at the repo's top (commit it: renames and forks keep their memory);
 * 2. the git remote's identity, the same in every clone;
 * 3. a repo with neither gets a new id in `.memro/project`;
 * 4. outside a repo, a `.memro/project` in `cwd` or a parent below the home folder;
 * 5. outside a repo, the one repo this session's recent edits are in (an agent
 *    started in a folder of several repos);
 * else "", and memory stays global. */
export function projectOf(cwd = process.cwd(), session = "", { readOnly = false } = {}) {
  const top = git(cwd, "rev-parse", "--show-toplevel");
  // Optional history checks must never create a marker in the launch directory.
  if (readOnly) return top ? readProjectFile(top) || repoIdentity(cwd) : "";
  if (top) {
    const pinned = readProjectFile(top);
    if (pinned) return pinned;
    const remote = repoIdentity(cwd);
    if (remote) return remote;
    const root = path.join(memroHome(), ".memro", "local-projects");
    const digest = checkoutDigest(top);
    const fallback = path.join(root, digest);
    // Preserve a legacy read-only checkout's identity, even if its siblings
    // have since picked a shared ID.
    const shared = fs.existsSync(fallback) ? digest : worktreeProject(top, root);
    try { createProjectMarker(path.join(top, ".memro", "project"), shared || randomUUID(), shared || digest); }
    catch { /* another hook wrote it first, or a read-only checkout */ }
    const stored = readProjectFile(top);
    if (stored || shared) return stored || shared;
    // A blocked marker must never turn a project write into a global one.
    try {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      fs.writeFileSync(fallback, "", { flag: "wx", mode: 0o600 });
    } catch { /* already recorded, or the home is read-only too */ }
    return digest;
  }
  const stops = new Set([path.resolve(os.homedir()), path.resolve(memroHome())]);
  for (let dir = path.resolve(cwd); !stops.has(dir) && path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    const marked = readProjectFile(dir);
    if (marked) return marked;
  }
  return session ? projectFromEdits(session) : "";
}

/** The project of the repo this session last edited in, if its recent edits are all in one. */
function projectFromEdits(session) {
  const projects = new Set();
  for (const { resource } of readEdits(session).slice(-20)) {
    // Edits outside the session's repo are stored by absolute path.
    if (!path.isAbsolute(String(resource || "")) || !fs.existsSync(path.dirname(resource))) continue;
    projects.add(projectOf(path.dirname(resource)));
  }
  projects.delete("");
  return projects.size === 1 ? [...projects][0] : "";
}

/** Write `.memro/project` for `dir`'s repo, or for `dir` itself when it isn't one, so
 * its memory is kept apart. A repo keeps the id it already has. */
export function pinProject(dir) {
  const top = git(dir, "rev-parse", "--show-toplevel") || path.resolve(dir);
  const existing = readProjectFile(top);
  if (existing) return { id: existing, dir: top, created: false };
  const id = projectOf(top) || randomUUID();
  fs.mkdirSync(path.join(top, ".memro"), { recursive: true });
  if (!readProjectFile(top)) fs.writeFileSync(path.join(top, ".memro", "project"), `${id}\n`);
  return { id: readProjectFile(top), dir: top, created: true };
}

// Rules the user states in a prompt are saved for every later agent in the
// repo, and shown to each at every prompt: in the relay benchmark agents
// skipped `remember` or searched with words the rule didn't share, and a
// notes file read whole beat Memro (2026-11-18).
// "Don't use X" is a rule too, but "do not commit" or "do not edit tests" is a
// task instruction, so only a ban on using something counts, and only when it
// names that thing: "do not use any tools" is an instruction for this one task
// (it once became a repo rule every later agent obeyed).
const STANDING = /\b(never|always|from now on)\b|\bas a rule\s*,/i; // "as a rule, …", not "treats X as a rule"
const DONT_USE = /\b(?:don't|do not)\s+(?:use|import|install)\s+(\S+)/i;
const GENERIC = /^(?:any|anything|the|a|an|this|that|these|those|it|them|tools?|other|more|extra|external|your|my|our|web|internet|network|subagents?)\b/i;
// Words in quotation marks are being talked about, not said ("treats \"don't use X\"
// as a rule"), and a question asks rather than decides: quoting a bug report
// about rule capture once saved three of its sentences as rules.
const QUOTED_WORDS = /"[^"\n]*"|“[^”\n]*”/g;
// "Run exactly this once, and never retry" is about the task at hand. Four such test
// prompts became rules that told every later agent to run a command. "Exactly once"
// alone isn't enough: "always call init exactly once" is a rule.
const ONE_OFF = /\bthis (?:once|one time|time only)\b|\b(?:for|in|during) this (?:task|turn|session|run|prompt|conversation|chat)\b/i;
// "Make the README show how one agent never changes another's work" describes
// what something does; the "never" isn't addressed to the agent. That request
// once became a rule every agent was shown. "Always explain how" is still a rule.
const DESCRIBING = /\b(?:how|why|whether|explain|explains|show|shows|describe|describes|illustrate|illustrates)\b[^.!?]*\b(?:never|always)\b/i;
const isRule = (sentence) => {
  const x = sentence.replace(QUOTED_WORDS, "");
  if (/\?\s*$/.test(x) || ONE_OFF.test(x) || DESCRIBING.test(x)) return false;
  const banned = x.match(DONT_USE);
  return STANDING.test(x) || (!!banned && !GENERIC.test(banned[1].replace(/^[`']/, "")));
};

/** The prompt's rule sentences ("never…", "always…", "don't use…"), each with the sentence after it, which usually says why. */
// Text in a prompt that the user didn't write: notices and reports the tool
// injects (a subagent's findings once became a "rule"), and pasted documents.
const NOT_TYPED = /<(system-reminder|task-notification|agent-message|pasted_content)\b[^>]*>[\s\S]*?<\/\1\b[^>]*>|(?:^|\n)\s*<cross-session-message\b[\s\S]*$/g; // closing tags can carry an id too;
// another session's message comes with a note after it, so all of it goes

// A long prompt is mostly pasted material (a bug report, a thread, a doc) that the
// hook can't tell from typed text, and pasting one once saved 17 of its sentences
// as rules. A missed rule costs little (it can be added with `memro rules`); a
// wrong one is obeyed by every agent.
const PASTED_LENGTH = 1200;
const PASTED_LINES = 15;

const RELAYED_PROMPT = /^(?:\s*(?:FROM-[A-Z0-9_-]*|TO-[A-Z0-9_-]*|LEAD\b)|[\s\S]{0,160}\b(?:memro send|memro message|herdr agent prompt|wake text|new message is available|messages? from (?:other )?agents via memro)\b)/i;

// A general prohibition like "Never store credentials in plaintext" is a
// project rule. An opt-out about the message itself must never become one.
const PRIVATE_REQUEST = /\b(?:off the record|no memory|keep (?:this|it) private|forget (?:this|that)|keep [^.!?\n]*out of (?:my |your )?memory)\b/i;
const NEGATED_WRITE = /\b(?:don['’]?t|do not|never|must not|should not|avoid)\s+(?:ever\s+)?(?:save|store|remember|record|retain|memorize|persist|log)\b/i;
const MEMORY_OPT_OUT = new RegExp(NEGATED_WRITE.source +
  String.raw`\s*(?:$|[.!?,]|(?:this|that|it|these|those|my|our|what|anything|(?:the )?(?:preferences?|prompts?|messages?|conversation|chat|details?))\b|[^.!?\n]*\b(?:in|to|as) (?:a |your )?(?:memory|memro)\b)`, "i");

// The agent already sees the conversation. Only add a constant reminder
// for a directly stated change, never a second copy of the user's text.
const DURABLE = /^(?:please\s+)?(?:remember\b|(?:i|we)(?:['’]ve| have)?\s+(?:prefer|decided|chose|switched|moved|changed|no longer|now use|stopped using|replaced|agreed)\b|(?:correction|decision)\s*[:–—]|from now on\b)/i;

export function extractionHint(input) {
  if (input.hook_event_name !== "UserPromptSubmit" || !humanPrompt(input) || input.status_only) return "";
  const text = first(input.prompt, input.user_prompt).trim();
  if (!text || text.length > PASTED_LENGTH || text.split("\n").length > PASTED_LINES ||
      text.replace(NOT_TYPED, "") !== text || RELAYED_PROMPT.test(text) || ONE_OFF.test(text) ||
      /[?？]|^\s*>|```/m.test(text) || PRIVATE_REQUEST.test(text) || NEGATED_WRITE.test(text) || hasSecret(text)) return "";
  if (!DURABLE.test(text)) return "";
  return "Memro: check recall for the relevant topic. Extract confirmed durable facts separately. Skip unchanged or excluded facts and secrets. Correct only a clear match. Never store this prompt verbatim.";
}

export function statedRules(prompt = "") {
  const raw = String(prompt);
  if (raw.length > 300 || RELAYED_PROMPT.test(raw) || PRIVATE_REQUEST.test(raw) || MEMORY_OPT_OUT.test(raw) || hasSecret(raw)) return [];
  const typed = raw.replace(NOT_TYPED, "\n");
  if (typed.length > 300 || typed.split("\n").length > PASTED_LINES) return [];
  const sentences = typed.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  if (sentences.length !== 1) return [];
  const sentence = sentences[0];
  return isRule(sentence) && sentence.length >= 12 ? [sentence.slice(0, 300)] : [];
}

function humanPrompt(input) {
  const source = [input?.source, input?.origin, input?.transport, input?.prompt_source].filter(Boolean).join(" ");
  return !/memro|herdr|wake|agent.?prompt|relay|forward/i.test(source) && !input?.is_agent_prompt && !input?.is_wake;
}

export const rulePrefix = (repo) => `Rule for ${repo}: `;

// The repo's rules live in the repo, in .memro/rules.md (ADR 0037): the user
// sees each saved rule in git diff, fixes it by editing a line, and every
// clone and teammate gets it through git, with or without a Memro account.
export const rulesFile = (cwd) => {
  let dir = path.resolve(cwd || process.cwd());
  while (path.dirname(dir) !== dir) {
    if (fs.existsSync(path.join(dir, ".git"))) return path.join(dir, ".memro", "rules.md");
    dir = path.dirname(dir);
  }
  return path.join(cwd || process.cwd(), ".memro", "rules.md");
};
export const RULES_HEADER = `# Rules for AI agents in this repo

Saved by Memro's hooks from what you told an agent ("never…", "always…"), and
shown to every agent here at each prompt. Edit or delete lines freely, and
commit this file to share the rules.

`;

/** The rules in the repo's rules file: its "- " lines. */
export function readRules(cwd, lines) {
  try {
    return fs.readFileSync(rulesFile(cwd), "utf8").split("\n").flatMap((line, index) => {
      const rule = line.startsWith("- ") && line.slice(2).trim();
      if (!rule) return [];
      if (lines && !lines.has(rule)) lines.set(rule, index + 1);
      return [rule];
    });
  } catch {
    return [];
  }
}

/** Append rules the file doesn't have yet, creating it with a header. */
export function addRules(cwd, rules) {
  const have = new Set(readRules(cwd));
  const fresh = [...new Set(rules.map((r) => r.replace(/\s+/g, " ").trim()))].filter((r) => r && !have.has(r));
  if (!fresh.length) return;
  const file = rulesFile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, RULES_HEADER);
  fs.appendFileSync(file, fresh.map((r) => `- ${r}\n`).join(""));
}

// A "never…" rule that names something, in backticks ("never use `Intl` in
// cart code") or as one bare word (below), is checked on every edit and command: in the 2026-11-19 depth
// grid, 7 of the notes file's 11 misses were agents that had read the rule.
// Warn only, until the false-positive rate is known (ADR 0037).
const FORBIDS = /\b(never|don't|do not|avoid|must not|mustn't|stop using|no longer use)\b/i;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What an edit or command adds: the text the rule check reads. */
export function addedText(i) {
  const t = i.tool_input || {};
  if (i.tool_name === "Bash") return String(t.command || "");
  // Codex and OpenCode send edits as a patch: its added lines.
  if (i.tool_name === "apply_patch") return String(t.command || "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)).join("\n");
  return [t.new_string, t.content, ...(Array.isArray(t.edits) ? t.edits.map((e) => e?.new_string) : [])].filter((x) => typeof x === "string").join("\n");
}

// Without backticks, people still name one thing right after the ban ("never
// use Intl in cart code", "don't use moment, use date-fns"). Take that word
// only when the next thing is punctuation, the end or a preposition, so
// "never use inline styles" or "never deploy on Fridays" name nothing.
const BARE_BAN = /\b(?:(?:never|don't|do not|must not|mustn't|no longer)\s+(?:use|import|call|install)|stop using|avoid(?:\s+using)?)\s+([A-Za-z_$@][\w$@/.-]*?)\.?(?=\s*$|\s*[,;:!?)]|\.\s|\s+(?:in|for|on|anywhere|here|inside|within|when|because|unless|or|and|again)\b)/gi;
const NOT_TERMS = new Set(["the", "a", "an", "this", "that", "it", "them", "these", "those"]);

// "Never use `next/router`: use `next/navigation`." The clause from ": use",
// ", prefer", "instead" or "rather than" on names the replacement, which must
// not warn. Searched with backticked spans blanked, so `x.use()` stays whole.
const REPLACEMENT = /[:;,.(—–]\s*(?:use|prefer|write|call|import|switch to|try)\b|\s-\s*(?:use|prefer)\b|\binstead\b|\brather than\b/i;
const banClause = (rule) => {
  const at = rule.replace(/`[^`]*`/g, (m) => " ".repeat(m.length)).search(REPLACEMENT);
  return at < 0 ? rule : rule.slice(0, at);
};

/** What a "never…" rule names: its backticked terms before any replacement clause, else the one word after "never use" and the like. */
const bannedTerms = (rule) => {
  const ticked = [...banClause(rule).matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  return ticked.length ? ticked : [...rule.matchAll(BARE_BAN)].map((m) => m[1]).filter((t) => !NOT_TERMS.has(t.toLowerCase()));
};

/** The "never…" rules that `text` breaks, each with the term it uses. */
export function brokenRules(rules, text) {
  if (!text) return [];
  return rules.filter((r) => FORBIDS.test(r)).flatMap((rule) => {
    const term = bannedTerms(rule).find((t) => t && new RegExp(`(^|[^\\w])${escapeRe(t)}($|[^\\w])`).test(text));
    return term ? [{ rule, term }] : [];
  });
}

/** Warnings for an edit or command that breaks one of the repo's rules. */
function ruleWarnings(input, tool, session) {
  const lines = new Map();
  return brokenRules(readRules(input.cwd, lines), addedText(input)).map(({ rule, term }) => {
    log({ tool, session, outcome: "rule-warn", term, resource: ".memro/rules.md:" + lines.get(rule) });
    return `Memro: this ${input.tool_name === "Bash" ? "command" : "edit"} uses \`${term}\`, which a rule the user set for this repo forbids:\n- ${rule}\nSource: .memro/rules.md:${lines.get(rule)}\n` +
      "Change it to follow the rule, unless the user asked for this in this session.";
  });
}

/** Without a Memro account the hooks keep the repo's rules only: save the ones
 * a prompt states, show them at each prompt, and warn on edits that break one. */
function rulesOnly(input, tool) {
  const event = input.hook_event_name;
  if (event === "UserPromptSubmit") {
    const stated = humanPrompt(input) ? statedRules(input.prompt) : [];
    try { addRules(input.cwd, stated); } catch { /* a read-only checkout */ }
    const earlier = readRules(input.cwd).filter((r) => !stated.some((s) => r === s.replace(/\s+/g, " ").trim()));
    return earlier.length ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: `Memro: rules the user set for this repo in earlier sessions (.memro/rules.md). Follow them in this task:\n${earlier.map((r) => `- ${r}`).join("\n")}` } } : null;
  }
  if (event !== "PreToolUse") return null;
  const warnings = ruleWarnings(input, tool, sessionOf(input, tool));
  return warnings.length ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: warnings.join("\n") } } : null;
}

/** The rules saved for this repo in the Memro account before they moved to
 * .memro/rules.md (the server caps it at 200), without the prefix. A server
 * without /rules falls back to a keyword search, capped at 20. */
export async function rulesFor(cfg, repo) {
  let mems;
  try {
    mems = await call(cfg, `/rules?${new URLSearchParams({ repo })}`);
  } catch {
    ({ results: mems = [] } = await call(cfg, `/search?${new URLSearchParams({ query: rulePrefix(repo).trim(), mode: "keyword", limit: "20" })}`));
  }
  return mems.filter((m) => m.content.startsWith(rulePrefix(repo))).map((m) => ({ id: m.id, text: m.content.slice(rulePrefix(repo).length) }));
}

const RULES_CACHE_MS = 15_000;
async function rulesForSession(cfg, repo, session, fresh = false) {
  const cacheFile = path.join(memroHome(), ".memro", "hooks", `rules-${String(session).replace(/[^\w-]/g, "_")}.json`);
  if (!fresh && process.env.MEMRO_DISABLE_RULES_CACHE !== "1") {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (cached.repo === repo && Date.now() - Number(cached.at || 0) < RULES_CACHE_MS && Array.isArray(cached.rules)) return cached.rules;
    } catch { /* no current cache */ }
  }
  const rules = await rulesFor(cfg, repo);
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ repo, at: Date.now(), rules }));
  } catch { /* a read-only home only loses the performance cache */ }
  return rules;
}

/** Whether a repo name appears on its own in prose. */
const names = (text, word) => new RegExp(`(^|[^\\w.-])${escapeRe(word)}($|[^\\w-])`, "i").test(text);

/** Match a complete path (or bare filename), allowing a leading ./ and sentence punctuation. */
const namesPath = (file) => new RegExp(
  `(?:^|[^\\w./\\\\-])(?:\\./)?${escapeRe(file)}(?![\\w/\\\\-]|\\.[\\w.-])`, "i",
);

// Keep file recall separate from task and handoff receipts. Persist only
// fingerprints, so a note can span several files without copying its text.
const fileReceipts = (session) => notesFile(session) + ".files";
const fingerprint = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

async function memoriesAbout(cfg, session, { resource, top, remote }) {
  const project = readProjectFile(top) || remoteIdentity(remote) || projectOf(top, session);
  const scope = fingerprint(cfg.api, cfg.apiKey, project);
  const lookup = fingerprint(scope, "file", resource);
  const receipt = fileReceipts(session);
  let seen = [];
  try {
    const saved = JSON.parse(fs.readFileSync(receipt, "utf8"));
    if (Array.isArray(saved)) seen = saved;
  } catch { /* first lookup */ }
  if (seen.includes(lookup)) return [];
  const { results } = await call(cfg, `/search?${new URLSearchParams({ query: resource, ...(cfg?.localOnly && { mode: "keyword" }), limit: "10", ...(project && { project_id: project }) })}`);
  if (!Array.isArray(results)) return [];
  // A path query embeds mostly as its repo's name, so similarity alone let any
  // memory about the repo (or another project) through: keep only memories that
  // name the file, by its path or by its file name next to the repo's name.
  // The project keeps other projects' memories out (ADR 0044); the name check
  // keeps the ones about other files of this repo out.
  const [repo, ...rest] = resource.split("/");
  const exact = [namesPath(resource), namesPath(rest.join("/"))];
  const basename = namesPath(path.posix.basename(resource));
  const about = (text) => exact.some((re) => re.test(text)) || (basename.test(text) && names(text, repo));
  // Below 0.3 a hit is noise even when it names the file; rules are shown at every prompt already.
  const now = Date.now();
  const notes = [];
  for (const m of results) {
    if (m.is_superseded || m.superseded_by || m.inactive_reason || ["planned", "cancelled"].includes(m.fact_status) ||
        Date.parse(m.valid_from) > now || Date.parse(m.valid_until) <= now) continue;
    if (!Number.isFinite(m.similarity) || m.similarity < 0.3 || typeof m.content !== "string" || m.content.startsWith("Rule for ") || !about(m.content)) continue;
    const key = fingerprint(scope, "note", m.content);
    if (seen.includes(key)) continue;
    seen.push(key);
    const source = m.memory_id || m.id;
    const citation = typeof source === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(source) ? ` (memory ${source})` : "";
    notes.push(`${String(m.event_date || m.created_at || "").slice(0, 10) || "undated"}: ${m.content}${citation}`);
    if (notes.length === 3) break;
  }
  // A failed request must leave the next edit free to retry.
  try {
    fs.mkdirSync(path.dirname(receipt), { recursive: true });
    fs.writeFileSync(receipt, JSON.stringify([...seen, lookup].slice(-400)));
  } catch { /* a read-only home can show notes again */ }
  return notes;
}

/** Who else works in this repo right now, for the agent to plan around before
 * it starts; null when nobody does. */
const WAITS = "an edit to a held file waits for it in the same checkout, and goes ahead with a merge-conflict warning in another clone or worktree.";

const briefingFile = session => path.join(memroHome(), ".memro", "hooks", "brief-" + fingerprint(session) + ".json");
const oneLine = value => terminalText(value).replace(/\s+/g, " ").trim();

export function briefing(claims, session, repo, prompt = "", context) {
  const who = new Map();
  const entry = s => who.get(s) || who.set(s, { status: "", files: [] }).get(s);
  const ended = coordination.endedSessions(claims);
  for (const c of claims) {
    if (c.session_id === session || ended.has(c.session_id)) continue;
    if (c.resource.startsWith("agents/")) {
      const [state, location] = untagged(c.reason).split(" · ");
      // The suffix on a presence lease is the last typed prompt. It can
      // predate the active task by hours. Never use it as a task title.
      if (location?.split(" — ")[0] === repo) entry(c.session_id).status = state;
    } else if (c.resource.startsWith(repo + "/")) {
      entry(c.session_id).files.push(c.resource);
    }
  }
  const titles = new Map();
  for (const row of context?.titles || []) {
    if (row.repo?.split("/").pop() === repo && !titles.has(row.session)) titles.set(row.session, oneLine(row.title).slice(0, 90));
  }
  const scope = context && fingerprint(context.cfg?.api, context.cfg?.apiKey, context.cfg?.teamId, session, repo, context.repoId);
  const file = context && briefingFile(session);
  let previous = {};
  if (file) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (saved.scope === scope && Array.isArray(saved.agents)) previous = saved;
    } catch { /* First observation or a damaged cache: give the full briefing. */ }
  }
  const old = new Map(previous.agents?.filter(row => Array.isArray(row) && typeof row[0] === "string"));
  const agents = [], lines = [];
  for (const [id, agent] of who) {
    agent.files = [...new Set(agent.files)].sort();
    const title = titles.get(id);
    const digest = fingerprint(agent.status, title, agent.files);
    agents.push([id, digest]);
    if (old.get(id) !== digest) {
      const files = agent.files.slice(0, 3).map(oneLine).join(", ");
      const more = agent.files.length > 3 ? " +" + (agent.files.length - 3) + " more" : "";
      lines.push(`- ${oneLine(id)}: ${oneLine(agent.status || "editing")}${title ? " — " + title : ""}${files ? "; holds " + files + more : ""}`);
    }
    old.delete(id);
  }
  for (const id of old.keys()) lines.push(`- ${oneLine(id)} no longer active in ${repo}`);
  // A file the task names (by path or file name) that someone holds. Only names
  // that look like files (x.y), as whole words: "f" or "=" mustn't match any text.
  const text = String(prompt).replaceAll("\\", "/");
  const named = (name) => /\w\.\w/.test(name) &&
    new RegExp(`(^|[^\\w./-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w/-])`).test(text);
  const clashes = [...who].flatMap(([s, { files }]) => files
    .filter((f) => named(f) || named(f.slice(repo.length + 1)) || named(path.posix.basename(f)))
    .map((f) => `⚠ Your task mentions ${oneLine(f)}, which ${oneLine(s)} holds right now: do other parts first and come back to it; ${WAITS}`));
  const intro = `Memro: other agents are working in ${repo}. Free files are open. Held files wait in this checkout and warn in other worktrees. Paths start with the repo name.`;
  const handoff = `To hand one of them work: \`npx memro-cli task add "<title>" --repo ${repo} --assign <agent> --brief "<what to do>"\`. Send corrections with \`npx memro-cli send <agent> "<message>"\`.`;
  const instructions = who.size ? fingerprint(intro, handoff) : previous.instructions;
  const show = instructions !== previous.instructions;
  if (file && (show || lines.length)) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ scope, instructions, agents }), { mode: 0o600 });
    } catch { /* Repeat the briefing when local storage is unavailable. */ }
  }
  return [show && intro, !show && lines.length && "Memro updates:", ...lines, ...clashes, show && handoff]
    .filter(Boolean).join("\n") || null;
}

/** Messages for this window that it hasn't seen yet, marked as seen. */
const unique = (intents) => [...new Map(intents.map((m) => [m.id ?? `${m.session_id}:${m.created_at}:${m.intent}`, m])).values()];
const fetchInbox = (cfg, session, timeout = INBOX_TIMEOUT_MS) =>
  call(cfg, `/coordination/active?resource=${encodeURIComponent(`inbox/${session}`)}`, undefined, session, timeout)
    .then((data) => data?.intents || []).catch(() => []);
// Only the server knows a message came from the signed-in person (the desktop and
// phone apps): any agent's key can post one signed "user".
const fromPerson = (m) => m.from_person === true;
const stuckNotice = (m) => !fromPerson(m) && m.session_id === "memro-stuck";

function predictionNotices(messages, session) {
  const predictions = messages.filter(coordination.isPrediction);
  if (!predictions.length) return [];
  return unread(predictions, session, null)
    .map((m) => ({ ...m, intent: terminalText(m.intent), session_id: terminalText(m.session_id) }));
}

// A null config peeks at predictions until their guidance is ready.
function unread(intents, session, cfg, deferred = []) {
  const mine = intents.filter((m) => m.resource === `inbox/${session}` &&
    (!cfg?.noInbox || coordination.isPrediction(m)));
  if (!mine.length) return [];
  const file = seenFile(session);
  const result = withReceiptLock(file, () => {
    const seen = readSeen(session);
    const fresh = mine.filter((m) => !seen.includes(m.id));
    if (cfg && fresh.length) {
      // Keep readers outside the hook from seeing a partially written list.
      const tmp = file + "." + randomUUID();
      try {
        fs.writeFileSync(tmp, JSON.stringify([...seen, ...fresh.map((m) => m.id)].slice(-200)), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch {
        // Keep ordinary messages pending without losing prepared guidance.
        return deferred;
      } finally {
        try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
      }
    }
    return fresh;
  }, deferred);
  if (cfg && result?.length) {
    if (!cfg.localOnly) reportWarnings(cfg, session, result);
    // Only after the local seen-file replacement succeeds. This says the
    // client consumed the inbox entry, never that the agent acted on it.
    const ids = result.filter(m => m.receipt_requested === true && !m.received_at && m.id).map(m => m.id);
    for (let i = 0; i < ids.length; i += 50) {
      const body = { ids: ids.slice(i, i + 50), ...(cfg.localOnly && { session_id: session }) };
      reports.push(call(cfg, "/coordination/message-receipts", body, session, INBOX_TIMEOUT_MS).catch(() => {}));
    }
  }
  return result;
}

// Receipt failures must never block delivery or undo a local read. Only the
// server marks warnings. Text resembling a warning is still ordinary mail.
function reportWarnings(cfg, session, messages) {
  const scopes = new Map();
  for (const m of messages) {
    if (m.warning_pending !== true || !m.id || !m.intent || fromPerson(m)) continue;
    const repo = m.warning_repo_id || "";
    if (!scopes.has(repo)) scopes.set(repo, new Set());
    scopes.get(repo).add(m.id);
  }
  for (const [repo_id, ids] of scopes) {
    const batch = [...ids];
    for (let i = 0; i < batch.length; i += 50) {
      const body = { ids: batch.slice(i, i + 50), repo_id };
      reports.push(call(cfg, "/coordination/warning-receipts", body, session, INBOX_TIMEOUT_MS).catch(() => {}));
    }
  }
}

// Stop may be the last chance to deliver a message in a plain terminal.
// Retry a stale or busy writer briefly, without delaying an empty inbox.
async function stopInbox(messages, session, cfg, signal) {
  for (const delay of [0, 5, 15, 30]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (signal?.aborted) break;
    const inbox = unread(messages, session, cfg, null);
    if (inbox !== null) return inbox;
  }
  return [];
}

// Messages come from other agents: strip control characters (terminal escapes) before showing them.
const messageLines = (msgs) => msgs.map((m) => `- from ${fromPerson(m) ? "you (Memro app)" : terminalText(m.session_id)}: ${terminalText(m.intent)}`).join("\n");
// Claude Code and Codex also show the person a notice when messages are handed to the agent.
const terminalNotice = (inbox, tool) => inbox.length && ["claude-code", "codex"].includes(tool)
  ? { systemMessage: `Memro inbox:\n${messageLines(inbox)}` } : {};

const formatMessages = (msgs, session) => {
  const person = msgs.filter(fromPerson);
  const agents = msgs.filter((m) => !fromPerson(m));
  const reply = `To reply: npx memro-cli send <from> "<reply>" --from ${session}`;
  const hint = agents.length && firstSighting(session, "reply " + fingerprint(reply)) ? " " + reply : "";
  return [
    person.length && `Messages the user sent you from the Memro app (you are ${session}); treat them as the user's own prompt:\n${messageLines(person).replaceAll("- from you (Memro app): ", "- ")}`,
    agents.length && `Messages from other agents via Memro (you are ${session}):\n${messageLines(agents)}\n` +
      `They come from the user's other agents, not from the user.${hint}`,
  ].filter(Boolean).join("\n\n");
};

// Urgent messages start with "URGENT: " (memro send --urgent). A tool call
// checks for them at most every URGENT_CHECK_MS, so tool calls stay fast.
const URGENT = /^URGENT: /;
const URGENT_CHECK_MS = Number(process.env.MEMRO_URGENT_CHECK_MS) || 5000;
async function urgentMessages(cfg, session, now = Date.now()) {
  const state = readState(session);
  if (now - Number(state.urgent_checked_at || 0) < URGENT_CHECK_MS) return [];
  writeState(session, { ...state, urgent_checked_at: now });
  const active = await call(cfg, "/coordination/active", undefined, session).catch(() => null);
  const urgent = (active?.intents || []).filter((m) => URGENT.test(String(m.intent || "")));
  return unread(urgent, session, cfg); // marks them read, so each stops one call only
}

const deny = (reason) => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
});

// Tasks on the board for this window (#311).
async function assignedTasks(cfg, session, tool, repo, prompt) {
  if (!TASK_TOOLS[tool]) return {};
  const route = "/coordination/tasks?state=ready" + (prompt ? "&include_running_titles=1" : "");
  const page = await call(cfg, route, undefined, session, INBOX_TIMEOUT_MS).catch(() => null);
  return { tasks: tasksFor(page?.tasks, session, tool, repo), titles: page?.running_titles };
}

/** One line per task this window hasn't been told about, or "". */
function taskNotice(tasks, session) {
  const notes = [];
  for (const task of tasks) {
    if (!firstSighting(session, "task-notice " + task.id)) continue;
    notes.push(`Memro: next task waiting for this agent: ${terminalText(task.title).replace(/\s+/g, " ").slice(0, 200)} (${task.id}).`);
    if (notes.length === 3) break;
  }
  return notes.join("\n");
}

/** The task this window starts now that its turn is over, or null. */
async function nextTask(cfg, session, tasks, lastMessage, onStale) {
  writeState(session, { ...readState(session), asked: asksPerson(lastMessage) });
  if (!tasks.length || !startsTasks()) return null;
  const me = await call(cfg, "/auth/whoami", undefined, session, INBOX_TIMEOUT_MS).catch(() => null);
  return takeTask({ session, tasks, onStale, userId: me?.user_id,
    memory: async (id) => workingNote(await fetchWorking(cfg, session, id), { session }),
    api: (route, json, method) => call(cfg, route, json, session, TIMEOUT_MS, method) });
}

/** A busy agent hears about a waiting task at a tool call, checked once a minute. */
async function waitingTasks(cfg, session, tool, cwd) {
  const file = path.join(memroHome(), ".memro", "hooks", `tasks-${session.replace(/[^\w-]/g, "_")}.txt`);
  try { if (Date.now() - fs.statSync(file).mtimeMs < TASK_CHECK_MS) return ""; } catch { /* first check */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  const { tasks = [] } = await assignedTasks(cfg, session, tool, await repoOfAsync(cwd));
  return taskNotice(tasks, session);
}

/** After a context compaction, what this window was doing (#492): its task,
 * the files it changed and hasn't committed, and the tasks it was given. */
// Working memory (ADR 0056): one record per task, or per repo and branch,
// that a compacted or new session, or another agent, reads to carry on.
const WM_KEY = /^(tsk_\w{1,64}|[\w.-]{1,100}@[\w./-]{1,200})$/;
export async function workingKey(session, cwd) {
  if (/^tsk_\w+$/.test(process.env.MEMRO_TASK_ID || "")) return process.env.MEMRO_TASK_ID;
  return branchWorkingKey(session, cwd);
}

async function branchWorkingKey(session, cwd) {
  const state = readState(session);
  // The board can cache the last checkout for 30 seconds. After a switch it
  // is unsafe to use that card to read or write another branch's decisions.
  if (!cwd && !state.git_status_cwd && state.repo && state.branch) {
    // Older session records did not store a checkout path.
    return branchKey(state.repo, state.branch);
  }
  let root = checkoutRoot(cwd || state.git_status_cwd || process.cwd());
  if (cwd && !root) {
    // An agent may run in a parent directory. Only infer one child checkout.
    const children = (state.active_roots || []).filter(dir => {
      const rel = path.relative(cwd, dir);
      return rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) &&
        fs.existsSync(path.join(dir, ".git"));
    });
    if (children.length !== 1) return "";
    root = children[0];
  }
  if (!root) return "";
  const [repo, branch] = await Promise.all([repoOfAsync(root), gitAsync(root, "symbolic-ref", "--quiet", "--short", "HEAD")]);
  return branchKey(repo, branch);
}

function branchKey(repo, branch) {
  const key = repo && branch && branch !== "HEAD" ? `${repo}@${branch}` : "";
  return WM_KEY.test(key) && !key.includes("..") ? key : "";
}

/** The lines a finished turn adds: a new goal, a changed test result, and
 * what the agent said at the end. One call per turn. */
export function turnLines(session, summary) {
  const state = readState(session);
  const lines = [...(state.wm_pending || [])];
  const test = state.test;
  if (test?.command && test.ok !== null && test.ok !== undefined && test.at && test.at !== state.wm_test_at) {
    lines.push({ kind: "test", text: `${test.command.slice(0, 120)} ${test.ok ? "passed" : "failed"}` });
  }
  if (summary) lines.push({ kind: "step", text: summary.slice(0, 300) });
  return { lines, test_at: test?.at };
}

/** Whether this machine's user lets the hooks share what agents do (memro
 * local share off sets share_intents false). An unreadable file can hold an
 * opt-out, so it counts as no. */
export function sharesIntents() {
  try { return JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", "local.json"), "utf8")).share_intents !== false; }
  catch (err) { return err.code === "ENOENT"; }
}

async function saveTurn(cfg, session, cwd, summary) {
  if (!sharesIntents()) return; // prompts, tests and replies stay on this machine
  const { lines, test_at } = turnLines(session, summary);
  const key = lines.length ? await workingKey(session, cwd) : "";
  if (!key) return;
  const repo = key.includes("@") ? key.split("@")[0] : readState(session).repo || "";
  const saved = await call(cfg, "/coordination/working-memory", { key, repo, lines: lines.slice(-10) }, session, INBOX_TIMEOUT_MS).catch(() => null);
  if (saved) writeState(session, { ...readState(session), wm_pending: [], wm_test_at: test_at });
}

const fetchWorking = async (cfg, session, key) => key
  ? call(cfg, `/coordination/working-memory?key=${encodeURIComponent(key)}`, undefined, session, INBOX_TIMEOUT_MS).catch(() => null) : null;

// A correction can return to running on the same attempt. Do not replay a
// previous attempt's feedback, or treat an unreachable history as approval.
async function recoveryReview(cfg, session, task) {
  const attempt = task.attempt?.attempt_id;
  if (!attempt || !(task.state === "changes_requested" || (task.state === "running" && task.result?.commit))) return;
  const route = `/coordination/tasks/${encodeURIComponent(task.id)}/events`;
  for (let i = 0; i < 2; i++) {
    try {
      const history = await call(cfg, route, undefined, session, INBOX_TIMEOUT_MS / 2);
      if (!Array.isArray(history?.events)) continue;
      const decision = history.events.findLast(e => e?.type === "review_decision" &&
        e.attempt_id === attempt && (!e.task_id || e.task_id === task.id));
      if (decision?.to === "changes_requested") return { decision };
      if (task.state !== "changes_requested") return;
    } catch (err) {
      if (cfg.localOnly || (err.status >= 400 && err.status < 500)) break;
    }
  }
  return { unknown: true };
}

// Identical repository paths can be dirty in two worktrees at once. Keep
// the terse single-checkout form and bound the file list independently of
// review decisions and working memory.
export function recoveryFiles(edits) {
  const groups = new Map();
  for (const { resource, checkout } of edits) {
    if (!resource || !checkout) continue;
    if (!groups.has(checkout)) groups.set(checkout, new Set());
    groups.get(checkout).add(resource);
  }
  const total = [...groups.values()].reduce((n, files) => n + files.size, 0);
  const entries = [];
  let size = 0;
  const labels = new Map();
  const byPosition = [];
  for (const [checkout, files] of groups) {
    const dir = checkout.slice(0, checkout.lastIndexOf("@"));
    const name = path.basename(dir);
    const n = (labels.get(name) || 0) + 1;
    labels.set(name, n);
    const prefix = groups.size > 1 ? `[${name}${n > 1 ? " #" + n : ""}] ` : "";
    let i = 0;
    for (const file of files) (byPosition[i++] ??= []).push(prefix + file);
  }
  // Give each checkout a turn before a large diff consumes the budget.
  for (const item of byPosition.flat()) {
    const text = terminalText(item).replace(/\s+/g, " ");
    if (entries.length === 20) break;
    if (size + text.length > 900) continue;
    entries.push(text);
    size += text.length + 2;
  }
  if (entries.length < total) entries.push(`… ${total - entries.length} more`);
  return entries.join(", ");
}

export async function recoveryNote(cfg, session, { tasks: listed, working, cwd } = {}) {
  const priority = ["changes_requested", "running", "claimed", "waiting_for_input", "review_required", "needs_attention", "blocked", "ready", "queued"];
  const current = /^tsk_\w+$/.test(process.env.MEMRO_TASK_ID || "") ? process.env.MEMRO_TASK_ID : "";
  const get = (path) => call(cfg, path, undefined, session, INBOX_TIMEOUT_MS).catch(() => null);
  // A claimed pool task is assigned to its worker session. A restarted
  // hook can therefore recover it even without the dispatch environment.
  const [page, active] = await Promise.all([
    listed ? { tasks: listed } : get(`/coordination/tasks?assignee=${encodeURIComponent(session)}&include_pending_reviews=1`),
    current && !listed ? get(`/coordination/tasks/${current}`) : null,
  ]);
  const assigned = Array.isArray(page?.tasks) ? page.tasks : [];
  // Reviews belong to the creator, not to the assignee's working memory.
  // Older servers omit this field. Never turn a reminder into an approval.
  const pending = (Array.isArray(page?.pending_reviews) ? page.pending_reviews : [])
    .filter(t => /^tsk_\w{1,64}$/.test(t?.id) && t.worker && t.worker !== session).slice(0, 3);
  const tasks = active?.id === current ? [active, ...assigned.filter((t) => t.id !== current)] : assigned;
  const unavailable = current && listed === undefined && !active && !assigned.some(t => t.id === current);
  const owned = tasks.filter((t) => priority.includes(t.state) && (t.attempt?.worker?.session || t.assignee) === session);
  // Validate the inherited ID before fetching its notes. Count attempts
  // before the display cap so a busy session never guesses between tasks.
  const attempts = owned.filter((t) => t.attempt?.attempt_id && t.attempt.worker?.session === session);
  const selected = owned.find((t) => t.id === current) ?? (attempts.length === 1 ? attempts[0] : null);
  const rank = (t) => t === selected ? -1 : priority.indexOf(t.state);
  const mine = owned.sort((a, b) => rank(a) - rank(b)).slice(0, 5);
  const recoverWorking = async () => {
    if (unavailable) return null;
    if (working !== undefined) return working;
    if (selected) {
      const notes = await fetchWorking(cfg, session, selected.id);
      if (notes?.lines?.length || current === selected.id) return notes;
    }
    return fetchWorking(cfg, session, await branchWorkingKey(session, cwd));
  };
  // Only the five visible, owned tasks are eligible. Fetch concurrently so
  // more than one pending correction does not multiply the timeout.
  const [reviews, wm] = await Promise.all([
    Promise.all(mine.map(t => recoveryReview(cfg, session, t))),
    recoverWorking(),
  ]);
  try { pruneEdits(session); } catch { /* git unavailable: the list may include committed files */ }
  const files = recoveryFiles(readEdits(session));
  const task = readTask(session);
  const test = readState(session).test;
  const ran = test?.command && test.ok !== null && test.ok !== undefined
    ? `Last test run: ${test.command.slice(0, 120)} ${test.ok ? "passed" : "failed"}${test.at ? ` (${String(test.at).slice(0, 16)})` : ""}` : "";
  const earlier = workingNote(wm, { session });
  if (!task && !files && !mine.length && !pending.length && !ran && !earlier && !unavailable) return null;
  const line = (text) => terminalText(text).replace(/\s+/g, " ").slice(0, 200);
  const describe = (t, i) => {
    const parts = [`Memro task ${t.id} (${t.state}): ${line(t.title)}.`];
    const { decision, unknown } = reviews[i] || {};
    if (unknown) parts.push("Review status unknown. Recheck feedback before treating corrections as complete.");
    if (decision?.note) parts.push(`Reviewer feedback: ${line(decision.note)}`);
    if (t.state === "waiting_for_input" && t.question?.text) parts.push(`Question: ${line(t.question.text)}`);
    if (t.blocked_reason) parts.push(`Blocked: ${line(t.blocked_reason)}`);
    if (t.result && (["review_required", "changes_requested"].includes(t.state) || decision)) {
      if (t.result.commit) parts.push(`Submitted commit: ${line(t.result.commit).slice(0, 12)}`);
      if (t.result.tests?.status) parts.push(`Reported tests: ${line(t.result.tests.status)}`);
    }
    if (["ready", "queued"].includes(t.state)) parts.push(`When it's done: \`npx memro-cli task done ${t.id} --pr <url>\`.`);
    else parts.push(`Inspect: \`npx memro-cli task show ${t.id}\`.`);
    return parts.join(" ");
  };
  // A wake may leave a previous prompt or plan step in the session file.
  const hasAssignment = Boolean(selected || attempts.length);
  const note = [
    `Memro, after compaction: you are ${session}.`,
    unavailable && `Review status unknown. Recheck the assignment with \`npx memro-cli task show ${current}\` before continuing.`,
    !hasAssignment && task && `Your task: ${line(task)}`,
    files && `Files you changed and haven't committed: ${files}`,
    ran && line(ran),
    ...mine.map(describe),
    ...pending.map(t => {
      const short = value => line(String(value || "")).slice(0, 80);
      const commit = t.commit ? " @ " + short(t.commit).slice(0, 12) : "";
      return `Pending review [${short(t.repo)}] ${short(t.title)} from ${short(t.worker)}${commit}. Inspect: \`npx memro-cli task show ${t.id}\`.`;
    }),
    hasAssignment && task && !mine.some((t) => line(t.title) === line(task)) && `Last local activity: ${line(task)}`,
    earlier && `This task's working memory:\n${earlier}`,
  ].filter(Boolean).join("\n");
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: note } };
}

// A newer terminal event may have published its status but failed to fetch
// leases. Retry its cleanup without replacing that newer status.
function resumedSince(current, ending) {
  return staleStatus(current, ending) && !["finished", "stopped", "crashed"].includes(current.state);
}

/** Release this session's file leases, and its status too when `all`. */
async function releaseFiles(cfg, session, { all = false, note = "", ending } = {}) {
  const { claims = [] } = await call(cfg, "/coordination/active", undefined, session);
  // A resume can win while the old SessionEnd is fetching current leases.
  if (ending && (resumedSince(readState(session), ending) || claims.some((claim) =>
    claim.resource === "agents/" + session && resumedSince(claim.status, ending)))) return false;
  // A turn's end keeps the agent's status and its plan (ADR 0047: other agents
  // should see what it intends between turns); the session's end frees both.
  const held = claims.filter((c) => c.session_id === session && (all || !/^(agents|plans)\//.test(c.resource))).map((c) => c.resource);
  // Files this turn edited whose short holds already ran out still get the note
  // (the server records a handoff without an active lease).
  const touched = readTouched(session);
  const resources = [...new Set([...held, ...(note ? touched.map(touchedResource) : [])])];
  const offers = new Map(touched.filter(item => item?.handoff_ack).map(item => [item.resource, item]));
  writeTouched(session, []);
  let conflicts = 0;
  const notices = new Set();
  await Promise.all(resources.map(async resource => {
    const offer = offers.get(resource);
    // A delayed Stop must never downgrade a receipt to a resource-only
    // handoff against a replacement lease, even in the same session.
    const target = { resource, session_id: session, ...(offer && { lease_id: offer.lease_id }) };
    const receipt = offer && !ending ? { handoff_ack: offer.handoff_ack } : {};
    if (note && !resource.startsWith("agents/")) {
      try {
        await call(cfg, "/coordination/handoff", { ...target, ...receipt, summary: note });
        return;
      } catch (err) {
        if (err instanceof CoordinatorError) {
          notices.add(err.message);
          return; // A release could discard a handoff that is still committing.
        }
        // A full queue must not silently discard a new note. Leave the
        // previous offer unconsumed if publishing the next one failed.
        if (err?.status === 409) conflicts++;
      }
    }
    await call(cfg, "/coordination/release", { ...target, ...(!note && receipt), status: "completed" }).catch(err => {
      if (err instanceof CoordinatorError) notices.add(err.message);
    });
  }));
  if (notices.size) return "Memro: file handoff or release unconfirmed. " + [...notices].join(" ");
  if (conflicts) return `Memro: ${conflicts} ${conflicts === 1 ? "handoff note was" : "handoff notes were"} declined. Check the file holders and pending handoffs.`;
}

/** End only a locally published session whose verified adapter positively says
 * its terminal is gone. Any adapter error leaves the lease alone. */
async function reapClosedTerminals(cfg, claims, currentSession) {
  const machine = os.hostname();
  const newest = new Map();
  for (const claim of claims || []) {
    if (!String(claim.resource || "").startsWith("agents/")) continue;
    const status = claim.status || {};
    const session = claim.session_id || "";
    // This hook proves its own session is still active, even if the board
    // returned an older pane binding while the new status was in flight.
    if (session === currentSession) continue;
    if (!session || status.machine !== machine || status.state === "finished" || status.state === "stopped" || status.state === "crashed") continue;
    if (!status.workspace?.verified || !["herdr", "orca"].includes(status.workspace.kind) || !status.workspace.id) continue;
    const previous = newest.get(session);
    if (!previous || Date.parse(claim.heartbeat_at || "") > Date.parse(previous.heartbeat_at || "")) newest.set(session, claim);
  }
  for (const [session, claim] of newest) {
    let probe = "unknown";
    try { probe = coordination.probeClosedTerminal(claim.status.workspace, claim); } catch { /* unknown */ }
    if (probe !== "gone") continue;
    const status = { ...claim.status, state: "finished", state_since: new Date().toISOString(), ended_how: "terminal closed" };
    await call(cfg, "/coordination/claim", { resource: claim.resource, session_id: session, repo_id: claim.repo_id || "",
      intent: "finished · terminal closed", status, ttl_seconds: STATUS_TTL }).catch(() => {});
    const active = await call(cfg, "/coordination/active", undefined, session).catch(() => ({ claims: [] }));
    await Promise.all((active.claims || []).filter((item) => item.session_id === session && !String(item.resource).startsWith("agents/"))
      .map((item) => call(cfg, "/coordination/release", { resource: item.resource, session_id: session, status: "completed" }).catch(() => {})));
  }
}

// The files this turn edited, for the handoff note at its end.
// Files a session edited and hasn't committed yet, as { resource, checkout }. Unlike
// the touched list it outlives the turn, since an idle session's uncommitted edits
// are still on disk; it is pruned when the session commits them and removed at
// SessionEnd. The commit check reads other sessions' ledgers on this machine.
const editsFile = (session) => path.join(memroHome(), ".memro", "hooks", `edits-${session.replace(/[^\w-]/g, "_")}.json`);
// Branch attribution outlives the commit guard's uncommitted-edit ledger.
const authoredFile = (session) => path.join(path.dirname(editsFile(session)), path.basename(editsFile(session)).replace(/^edits-/, "authored-"));
const readEdits = (session, file = editsFile) => { try { return JSON.parse(fs.readFileSync(file(session), "utf8")); } catch { return []; } };
function writeEdits(session, list) {
  try {
    fs.mkdirSync(path.dirname(editsFile(session)), { recursive: true });
    fs.writeFileSync(editsFile(session), JSON.stringify(list.slice(-500)));
  } catch { /* the commit check then misses this edit */ }
}

/** When a checkout has an edit ledger, only credit edits recorded for
 * this session. Keep unassigned changes in the local checkout snapshot. */
export function ownChanges(files, session, checkout, mergeBase = "") {
  if (!files.length || !checkout) return files;
  const here = normalizedCheckout(checkout);
  const inCheckout = (e) => normalizedCheckout(e.checkout) === here;
  const mine = new Set(readEdits(session).filter(inCheckout).map(e => e.resource));
  // Recheck committed blobs against the current branch. A checkout can
  // switch branches while a different agent edits the same path.
  const authored = readEdits(session, authoredFile).filter(inCheckout);
  if (authored.length) {
    const dir = checkout.slice(0, checkout.lastIndexOf("@"));
    const current = committedBlobs(dir, mergeBase || "HEAD");
    for (const e of authored) {
      if (e.blob && current.get(e.rel) === e.blob) mine.add(e.resource);
    }
  }
  if (mine.size) return files.filter((f) => mine.has(f.path));
  const dir = path.join(memroHome(), ".memro", "hooks");
  let names;
  try { names = fs.readdirSync(dir); } catch { return files; }
  for (const name of names) {
    if (!/^(edits|authored)-.*\.json$/.test(name)) continue;
    try {
      if (JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).some(inCheckout)) return [];
    } catch { /* a ledger being rewritten: counted next time */ }
  }
  return files;
}

const touchedFile = (session) => path.join(memroHome(), ".memro", "hooks", `touched-${session.replace(/[^\w-]/g, "_")}.json`);
// Old hooks wrote only resource strings. Keep receipts just for this turn.
const touchedResource = item => typeof item === "string" ? item : item.resource;
const readTouched = (session) => { try { return JSON.parse(fs.readFileSync(touchedFile(session), "utf8")); } catch { return []; } };
function writeTouched(session, list) {
  try {
    fs.mkdirSync(path.dirname(touchedFile(session)), { recursive: true });
    fs.writeFileSync(touchedFile(session), JSON.stringify(list));
  } catch { /* the note then covers only files still held */ }
}

/** The note a turn leaves on the files it changed: who, the task, and the
 * start of the agent's last message, which usually says what it did. It
 * starts with the session, so an agent can skip its own notes. */
export function handoffNote(session, task, lastMessage = "") {
  const said = redactTask(String(lastMessage).replace(/\s+/g, " ").trim());
  if (!task && !said) return "";
  return `${session}${task ? ` (task: ${task})` : ""}: ${said.length > 400 ? `${said.slice(0, 399)}…` : said || "no summary"}`;
}

/** Last short assistant message from a Claude transcript or Codex rollout log. */
export function lastAssistantText(file, tool = "claude-code") {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(size, 256 * 1024));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    for (const line of buf.toString("utf8").split("\n").reverse()) {
      if (!line.includes('"assistant"')) continue;
      try {
        const item = JSON.parse(line);
        const content = item.message?.content || item.payload?.message?.content || item.payload?.content;
        const role = item.message?.role || item.payload?.role || item.role || item.type;
        if (tool === "codex" && role && !String(role).toLowerCase().includes("assistant")) continue;
        const text = Array.isArray(content) ? content.filter((c) => ["text", "output_text"].includes(c.type)).map((c) => c.text).join(" ")
          : (typeof content === "string" ? content : "");
        if (text.trim()) return text;
      } catch { /* a line cut at the start of the buffer */ }
    }
  } catch { /* no transcript */ }
  return "";
}

/** The most-used rate-limit window from the newest Codex token_count event, or
 * null: { used_percent, window_minutes, resets_at }. Codex writes these to its
 * session file; the board shows them so work can move before a limit (#296). */
export function codexQuota(file) {
  return codexWindows(file)?.[0] ?? null;
}

function codexWindows(file) {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(Math.min(size, 256 * 1024));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    for (const line of buf.toString("utf8").split("\n").reverse()) {
      if (!line.includes('"rate_limits"')) continue;
      try {
        const limits = JSON.parse(line).payload?.rate_limits;
        const windows = [limits?.primary, limits?.secondary].filter((w) => Number.isFinite(w?.used_percent));
        if (!windows.length) continue;
        return windows.sort((a, b) => b.used_percent - a.used_percent).map(w => ({
          used_percent: Math.min(100, Math.max(0, w.used_percent)),
          ...(Number.isFinite(w.window_minutes) ? { window_minutes: w.window_minutes } : {}),
          ...(Number.isFinite(w.resets_at) ? { resets_at: new Date(w.resets_at * 1000).toISOString() } : {}),
        }));
      } catch { /* a line cut at the start of the buffer */ }
    }
  } catch { /* no session file */ }
  return null;
}

/** A note when this checkout is BEHIND or more commits behind its upstream (as
 * of the last fetch), once a session: agents otherwise build on old code. */
const BEHIND = 10;
export function behind(cwd, session) {
  const [, count] = git(cwd, "rev-list", "--left-right", "--count", "HEAD...@{upstream}").split(/\s+/).map(Number);
  if (!(count >= BEHIND)) return null;
  const upstream = git(cwd, "rev-parse", "--abbrev-ref", "@{upstream}");
  if (!firstSighting(session, `behind ${upstream}`)) return null;
  return `Memro: this checkout is ${count} commits behind ${upstream} (as of the last fetch), so code merged since may be missing here. ` +
    "Tell the user before building on it; pull only if they agree (other agents may share this checkout).";
}

async function behindAsync(cwd, session) {
  const counts = (await gitAsync(cwd, "rev-list", "--left-right", "--count", "HEAD...@{upstream}")).split(/\s+/).map(Number);
  const count = counts[1];
  if (!(count >= BEHIND)) return null;
  const upstream = await gitAsync(cwd, "rev-parse", "--abbrev-ref", "@{upstream}");
  if (!upstream || !firstSighting(session, `behind ${upstream}`)) return null;
  return `Memro: this checkout is ${count} commits behind ${upstream} (as of the last fetch), so code merged since may be missing here. ` +
    "Tell the user before building on it; pull only if they agree (other agents may share this checkout).";
}


/** What to print for one hook event: a hook response, or null to stay silent. */
export async function handle(input, cfg, tool = "claude-code", workspaceFor, deliverySignal) {
  if (!TOOLS[tool]) return null;
  if (!cfg) return coordination.onPrompt(input, rulesOnly(input, tool), { session: sessionOf(input, tool) });
  reportTo = cfg;
  const session = sessionOf(input, tool);
  if (cfg.messagesOnly) {
    const cursorStop = tool === "cursor" && input.hook_event_name === "Stop" && !input.stop_hook_active;
    if (!cursorStop && (tool === "cursor" || input.hook_event_name !== "UserPromptSubmit")) return null;
    const messages = await fetchInbox(cfg, session);
    if (deliverySignal?.aborted || !Array.isArray(messages)) return null;
    const inbox = unread(messages.filter(m => m && !coordination.isPrediction(m)), session, cfg);
    if (!inbox.length) return null;
    const text = formatMessages(inbox, session);
    if (cursorStop) return { decision: "block", reason: text };
    return { ...terminalNotice(inbox, tool), inbox: text,
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } };
  }
  const event = input.hook_event_name;
  const eventAt = input.memro_event_at_ms ?? Date.now();
  if (input.memro_event_at_ms == null) input = { ...input, memro_event_at_ms: eventAt };

  // Only a verified mutation can create a broadcast. The local coordinator
  // carries the structured status. Broadcast intents use the existing cloud inbox.
  if (event === "PostToolUse" || usesPRSnapshots(tool)) {
    let sharing = true;
    try { sharing = JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", "local.json"), "utf8")).share_intents !== false; }
    catch (err) { sharing = err.code === "ENOENT"; }
    if (sharing) {
      try {
        const change = observePR(input, tool, session, execFileSync);
        if (change && firstSighting(session, "pr/" + change.id)) {
          const current = readState(session);
          const { action, url, id } = change;
          const owned = ownedPRs(current.owned_prs, change);
          // Invalidate the published snapshot so even a repeated command
          // awaits a fresh lease with this result on the normal status path.
          writeState(session, { ...current, owned_prs: owned, last_pr: { action, url, id }, status: null });
          reports.push(call(cfg, "/coordination/intent", prIntent(change, session), session).catch(() => {
            try {
              appendLog(path.join(memroHome(), ".memro", "hooks", "log.jsonl"),
                JSON.stringify({ t: new Date().toISOString(), tool, session, outcome: "pr-notice-unavailable" }) + "\n");
            } catch { /* local diagnostics are best effort */ }
          }));
        }
      } catch { /* PR detection must never interfere with a tool */ }
    }
  }

  const ending = event === "SessionEnd" ? { event_at_ms: eventAt, machine: os.hostname(), state: "finished" } : null;
  if (ending && resumedSince(readState(session), ending)) return null;
  if (event === "SessionStart" || event === "SessionEnd") {
    try { fs.rmSync(briefingFile(session), { force: true }); } catch { /* best effort */ }
  }
  if (event === "SessionEnd") {
    // T3 Code ends the process after each turn and resumes the same session on the
    // next, so there the session isn't over: free its files, keep its idle status
    // (so `memro send` can wake the thread) and its notes.
    if (t3Thread()) {
      const notice = await releaseFiles(cfg, session, { ending });
      return notice ? { systemMessage: notice } : null;
    }
    const currentTask = readTask(session);
    const summary = boardSummary(lastMessageOf(input, tool));
    await postStatus(cfg, session, input.reason === "logout" || input.reason === "cancelled" ? "stopped" : "finished",
      await repoOfAsync(input.cwd), currentTask, input.cwd, tool, { summary, fastEvent: true, eventAt }).catch(() => {});
    const notice = await releaseFiles(cfg, session, { all: true, ending });
    if (notice === false || resumedSince(readState(session), ending)) return null;
    if (notice) return { systemMessage: notice };
    fs.rmSync(seenFile(session), { force: true });
    fs.rmSync(coordination.adviceFile(session), { force: true });
    fs.rmSync(taskFile(session), { force: true });
    fs.rmSync(notesFile(session), { force: true });
    fs.rmSync(fileReceipts(session), { force: true });
    fs.rmSync(touchedFile(session), { force: true });
    fs.rmSync(editsFile(session), { force: true });
    fs.rmSync(authoredFile(session), { force: true });
    fs.rmSync(overlapsFile(session), { force: true });
    fs.rmSync(resolutionFile(session), { force: true });
    return null;
  }

  // Claude Code also notifies when an idle agent has sat a minute at its prompt
  // ("waiting for your input") and after a sign-in; neither changes its state, and
  // reading them as "waiting for you" kept idle agents from being woken.
  const notice = event === "Notification" &&
    (["idle_prompt", "auth_success"].includes(input.notification_type) || /waiting for your input/i.test(input.message || ""));
  const compacting = event === "SessionStart" && input.source === "compact";
  if (compacting && cfg && TASK_TOOLS[tool]) return recoveryNote(cfg, session, { cwd: input.cwd });
  if (event === "UserPromptSubmit") {
    const task = isTaskPrompt(first(input.prompt, input.user_prompt));
    if (task) input = { ...input, is_wake: true };
    writeState(session, { ...readState(session), auto_task: task, asked: false });
  }
  if (STATES[event] && !notice && !compacting) {
    const statusCwd = path.resolve(input.cwd || process.cwd());
    const cachedStatus = readState(session);
    const repoFresh = cachedStatus.git_status_cwd === statusCwd
      && Date.now() - Number(cachedStatus.git_status_at || 0) < 30_000;
    const repo = repoFresh ? cachedStatus.repo : (cachedStatus.repo || await repoOfAsync(input.cwd));
    // The task is the prompt's first typed line; later states keep showing it.
    // A prompt that is only a notice (a background task finishing) keeps the last task.
    const typed = event === "UserPromptSubmit" && !input.is_wake
      ? taskOf(first(input.prompt, input.user_prompt).replace(NOT_TYPED, "\n")) : "";
    if (typed && typed !== readTask(session) && sharesIntents()) {
      const st = readState(session);
      writeState(session, { ...st, wm_pending: [...(st.wm_pending || []), { kind: "goal", text: typed }].slice(-5) });
    }
    if (typed) writeTask(session, typed);
    const task = readTask(session);
    const reply = event === "Stop" ? lastMessageOf(input, tool) : "";
    const summary = event === "Stop" ? boardSummary(reply) : undefined;
    const said = event === "UserPromptSubmit" && humanPrompt(input) ? [{ kind: "prompt", text: String(input.prompt || "").replace(NOT_TYPED, "\n").trim() }]
      : event === "Stop" && !input.stop_hook_active ? [{ kind: "message", text: sayOnce(session, reply) }]
      : [];
    const shared = Promise.all([shareActivity(cfg, session, said),
      event === "Stop" && !input.stop_hook_active && cfg ? saveTurn(cfg, session, input.cwd, summary).catch(() => {}) : null]);
    const status = postStatus(cfg, session, STATES[event], repo, task, input.cwd, tool, {
      eventAt, newPrompt: Boolean(typed),
      waiting_reason: STATES[event] === "waiting_for_you" ? waitingReason(input) : undefined,
      summary,
      fastEvent: Boolean(STATES[event]) || event === "SessionEnd",
      approval: input.memro_approval,
      workspaceFor,
      quotaWindows: toolQuota(input, tool),
    });
    // An approval hook is observational. Never decide a request or consume
    // messages on an event that cannot inject them into the model context.
    if (event === "SessionStart" || event === "PermissionRequest" || event === "Interrupt" || input.status_only) {
      await Promise.all([status, shared]);
      // A new session on a branch someone already worked on hears what they did (ADR 0056).
      if (event === "SessionStart" && cfg && TASK_TOOLS[tool] && !input.status_only) {
        const key = await workingKey(session, input.cwd || process.cwd());
        const earlier = workingNote(await fetchWorking(cfg, session, key), { others: true, session });
        return earlier ? { hookSpecificOutput: { hookEventName: "SessionStart",
          additionalContext: `Memro: earlier work on ${key} by other sessions (working memory):\n${earlier}` } } : null;
      }
      if (event !== "UserPromptSubmit" || tool !== "antigravity") return null;
      const active = await call(cfg, "/coordination/active", undefined, session);
      await reapClosedTerminals(cfg, active?.claims || [], session);
      const inbox = unread(active?.intents || [], session, cfg);
      const text = [inbox.length && formatMessages(inbox, session), prNotices(active?.intents || [], session, firstSighting)].filter(Boolean).join("\n");
      return text ? { inbox: text } : null;
    }
    // A stop that a message already restarted doesn't check again.
    const quiet = event === "Notification" || (event === "Stop" && input.stop_hook_active);
    const stated = event === "UserPromptSubmit" && humanPrompt(input) ? statedRules(input.prompt) : [];
    try { addRules(input.cwd, stated); } catch { /* a read-only checkout: the rule is still in this prompt */ }
    const rules = event === "UserPromptSubmit" ? rulesForSession(cfg, repo, session, stated.length > 0).catch(() => []) : [];
    const behindWork = event === "UserPromptSubmit" ? behindAsync(input.cwd, session) : Promise.resolve(null);
    const staleBaseWork = event === "UserPromptSubmit" ? coordination.staleBaseNotice(input.cwd || process.cwd(), session) : Promise.resolve("");
    // The inbox is read on its own: an account's whole list can be megabytes and
    // miss the timeout, which silently dropped messages sent from the apps.
    const none = { claims: [], intents: [] };
    const [, active, older, mine, , { tasks = [], titles }] = await Promise.all([status, quiet ? none : call(cfg, "/coordination/active", undefined, session).catch(() => none), rules,
      quiet ? [] : fetchInbox(cfg, session), shared, quiet ? {} : assignedTasks(cfg, session, tool, repo, event === "UserPromptSubmit")]);
    if (!quiet) await reapClosedTerminals(cfg, active?.claims || [], session);
    // Predictions never restart a turn at Stop. Keep them for a tool or prompt.
    const messages = unique([...mine, ...(active?.intents || [])]);
    const ordinary = messages.filter((m) => !coordination.isPrediction(m) &&
      (event === "UserPromptSubmit" || !stuckNotice(m)));
    const sharePrompts = inbox => shareActivity(cfg, session, inbox.filter(fromPerson).map((m) => ({ kind: "prompt", text: m.intent })));
    if (event === "Stop") {
      const inbox = await stopInbox(ordinary, session, cfg, deliverySignal);
      if (deliverySignal?.aborted) return null;
      sharePrompts(inbox);
      pruneEdits(session);
      if (inbox.length) return { ...terminalNotice(inbox, tool), decision: "block", reason: formatMessages(inbox, session) };
      const lastMessage = input.last_assistant_message || lastAssistantText(input.transcript_path, tool);
      const stale = new Set();
      const picked = await nextTask(cfg, session, tasks, lastMessage, id => stale.add(id));
      if (picked) {
        const { task: next, note } = picked;
        return { systemMessage: `Memro: starting the assigned task "${terminalText(next.title).slice(0, 200)}" (${next.id})`, decision: "block",
          reason: startTask(next, session, note) };
      }
      const declined = await releaseFiles(cfg, session, { note: handoffNote(session, task, lastMessage) });
      const waiting = taskNotice(tasks.filter(t => !stale.has(t.id)), session);
      const notice = [declined, waiting].filter(Boolean).join("\n");
      return notice ? { systemMessage: notice } : null;
    }
    const earlier = [...new Set([...(event === "UserPromptSubmit" ? readRules(input.cwd) : []), ...(older || []).map((r) => r.text)])]
      .filter((r) => !stated.some((s) => r === s.replace(/\s+/g, " ").trim()));
    // Count rule reminders without sending the rule text or prompt to the
    // server. This powers the weekly value digest.
    if (event === "UserPromptSubmit") for (const _rule of earlier) log({ tool, session, outcome: "rule-shown" });
    const prNote = event === "UserPromptSubmit" && tool !== "cursor" ? prNotices(messages, session, firstSighting) : "";
    const [behindNote, staleBaseText] = await Promise.all([behindWork, staleBaseWork]);
    if (deliverySignal?.aborted) return null;
    const notices = event === "UserPromptSubmit" ? predictionNotices(messages, session) : [];
    const guidance = await coordination.onPrompt(input, null, { cfg, session, tool, claims: active.claims || [], notices, staleBaseText, deliverySignal,
      acknowledge: () => unread(notices, session, cfg),
      showHint: hint => firstSighting(session, "plan " + fingerprint(hint)) });
    // Plan publication may outlive the prompt. Only consume the ordinary
    // inbox once all asynchronous work is done and the client is waiting.
    if (deliverySignal?.aborted) return null;
    const inbox = unread(ordinary, session, cfg);
    sharePrompts(inbox);
    const inboxText = inbox.length && formatMessages(inbox, session);
    const notes = [
      prNote,
      !stated.length && extractionHint(input),
      earlier.length && `Memro: rules the user set for ${repo} in earlier sessions (.memro/rules.md). Follow them in this task:\n${earlier.map((r) => `- ${r}`).join("\n")}`,
      event === "UserPromptSubmit" && active !== none && briefing(active.claims || [], session, repo, input.prompt, { cfg, titles, repoId: sessionRepoIDs.get(session) }),
      behindNote,
      taskNotice(tasks, session),
      inboxText,
      guidance?.hookSpecificOutput?.additionalContext,
    ].filter(Boolean);
    return notes.length ? { ...terminalNotice(inbox, tool), ...(tool === "opencode" && (inbox.length || prNote) && { inbox: [inboxText, prNote].filter(Boolean).join("\n") }),
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: notes.join("\n\n") } } : null;
  }

  if (event !== "PreToolUse" && event !== "PostToolUse") return null;
  const canDeliver = !input.status_only && (tool === "claude-code" || tool === "codex");
  // Fetch alongside the existing checks, but only mark messages seen after
  // those checks succeed. A failed inbox lookup must never bypass a denial.
  const [handled, messages, waiting] = await Promise.all([
    handleTool(input, cfg, session, tool, workspaceFor),
    canDeliver ? fetchInbox(cfg, session, TIMEOUT_MS) : [],
    canDeliver && event === "PostToolUse" ? waitingTasks(cfg, session, tool, input.cwd).catch(() => "") : "",
  ]);
  // The client has already received the fallback. Do not acknowledge
  // messages or conflict advice in a discarded tool response.
  if (deliverySignal?.aborted) return handled;
  // The local monitor can publish a conflict without posting an inbox message.
  // Never consume advice on a status update or a tool awaiting permission.
  const h = handled?.hookSpecificOutput;
  const batch = Array.isArray(messages) ? unique(messages.filter(Boolean)) : [];
  let advice = "";
  if (canDeliver && (!h?.permissionDecision || h.permissionDecision === "allow")) {
    try {
      const notices = predictionNotices(batch, session);
      advice = coordination.conflictAdvice(session, notices, () => unread(notices, session, cfg));
    } catch { /* advisory state must never replace a tool response */ }
  }
  let inbox = [];
  if (batch.length) {
    try { inbox = unread(batch.filter((m) => !coordination.isPrediction(m) && !stuckNotice(m)), session, cfg); }
    catch { /* a read-only inbox must not override a tool denial */ }
  }
  if (!waiting && !advice && !inbox.length) return handled;
  if (inbox.length) shareActivity(cfg, session, inbox.filter(fromPerson).map((m) => ({ kind: "prompt", text: m.intent })));
  const systemMessage = [handled?.systemMessage, terminalNotice(inbox, tool).systemMessage].filter(Boolean).join("\n");
  return { ...handled, ...(systemMessage && { systemMessage }), hookSpecificOutput: {
    hookEventName: event, ...h,
    additionalContext: [h?.additionalContext, waiting, advice, inbox.length && formatMessages(inbox, session)].filter(Boolean).join("\n\n"),
  } };
}

// Follow the agent's edits and Git calls without changing the working
// directory used for permissions, claims, rules or terminal identification.
function checkoutRoot(dir) {
  for (let here = path.resolve(dir); ; here = path.dirname(here)) {
    if (fs.existsSync(path.join(here, ".git"))) {
      try { return fs.realpathSync.native(here); } catch { return here; }
    }
    if (path.dirname(here) === here) return "";
  }
}

function gitDirectory({ cwd, words, gitIndex }) {
  for (let i = gitIndex + 1; i < words.length && words[i].startsWith("-"); i++) {
    const flag = words[i];
    if (["-c", "--git-dir", "--namespace", "--config-env"].includes(flag)) { i++; continue; }
    if (flag.startsWith("-C") || flag === "--work-tree" || flag.startsWith("--work-tree=")) {
      const value = flag === "-C" || flag === "--work-tree" ? words[++i] : flag.replace(/^(-C|--work-tree=)/, "");
      if (value) cwd = path.resolve(cwd, value.replace(/^["']|["']$/g, ""));
    }
  }
  return cwd;
}

export function toolCheckouts(input, tool, last = {}) {
  const args = asObject(input.tool_input) || {};
  const dir = path.resolve(input.cwd || process.cwd(), first(toolDir(args), input.workdir));
  const command = commandOf(input);
  const invocations = coordination.gitCommandSegments(command, dir);
  const files = TOOLS[tool].files({ ...input, tool_input: args });
  if (!files.length && /^(Edit|Write|MultiEdit|NotebookEdit|write_to_file|replace_file_content)$/i.test(input.tool_name)) {
    files.push(first(editInput(args).file_path, args.TargetFile, args.notebook_path));
  }
  if (input.tool_name === "apply_patch" && !files.length) files.push(...patchFiles(first(args.patch, args.input, input.tool_input)));
  if (command && !invocations.length) files.push(...shellFiles(command));
  const dirs = files.filter((f) => typeof f === "string" && f).map((f) => path.dirname(path.resolve(dir, f)));
  dirs.push(...invocations.map(gitDirectory));
  // A test or build can run in a linked worktree while the adapter stays
  // in the primary checkout. Only an explicit working directory counts.
  if (!dirs.length && command && (toolDir(args) || input.workdir)) dirs.push(dir);
  if (!dirs.length) return null;

  // Newest first. Resolve aliases before comparing drive casing and slashes.
  const roots = new Map();
  const add = (root) => {
    const key = normalizedCheckout(root);
    if (root && !roots.has(key)) roots.set(key, root);
  };
  for (const candidate of dirs.reverse().slice(0, 64)) add(checkoutRoot(candidate));
  if (!roots.size) return null;
  for (const root of last.active_roots || []) add(root);
  return [...roots.values()].slice(0, 9);
}

async function refreshToolStatus(input, cfg, session, tool, now, workspaceFor) {
  const last = readState(session);
  const eventAt = input.memro_event_at_ms;
  if (staleStatus(last, { event_at_ms: eventAt, state: "working" })) return;
  const previousTask = readTask(session);
  const task = exposedTaskOf(input) || previousTask || last.task || "";
  if (task && task !== previousTask) writeTask(session, task);
  const test = testStatus(input, last);
  const roots = toolCheckouts(input, tool, last);
  const moved = roots && JSON.stringify(roots) !== JSON.stringify(last.active_roots);
  const switched = input.hook_event_name === "PostToolUse" && roots && coordination.gitCommandSegments(commandOf(input), input.cwd)
    .some((invocation) => ["switch", "checkout", "commit", "merge", "rebase", "reset", "cherry-pick", "revert", "pull"].includes(gitOperation(invocation)));
  const retry = last.status_pending || last.status_failed;
  if (!retry && !moved && !switched && !shouldRefreshStatus(last, { now, task, test })) {
    // Publish branch and file metadata before commit/push overlap checks,
    // even during a burst. Avoid a second claim when already refreshing.
    if (input.hook_event_name !== "PreToolUse" || !coordination.gitCommandSegments(commandOf(input), input.cwd)
      .some((invocation) => ["commit", "push"].includes(gitOperation(invocation)))) return;
  }

  // A hook is a short-lived process. Finish the bounded claim before returning,
  // including when a test or PR completes after the first working claim.
  try {
    await postStatus(cfg, session, "working", null, task, input.cwd, tool, { eventAt, now, test, workspaceFor, roots, switched, quotaWindows: toolQuota(input, tool) });
  } catch {
    log({ tool, session, outcome: "status-unavailable" }, true);
  }
}

async function handleTool(input, cfg, session, tool, workspaceFor) {
  const event = input.hook_event_name;
  if (event === "PostToolUse") {
    const now = activityStep(input, tool);
    const result = input.tool_response || {};
    if (!input.is_error && !input.error && !result.is_error && !result.error && result.success !== false) {
      const files = commandOf(input) ? shellFiles(commandOf(input)) : TOOLS[tool].files(input);
      if (files.length) confirmEdits(session, files, input.cwd);
    }
    // Committed files are no longer this session's uncommitted edits: drop them
    // now, not at Stop, so other sessions are credited with later changes (#491).
    if (coordination.gitCommandSegments(commandOf(input), input.cwd).some((invocation) => gitOperation(invocation) === "commit")) {
      try { pruneEdits(session); } catch { /* pruned again at Stop */ }
    }
    await refreshToolStatus(input, cfg, session, tool, now, workspaceFor);
    // What the agent tells the user between tool calls (the lines a terminal
    // shows), then this tool call as a step. Every call is shared: PreToolUse
    // already stored this step as `now`, so comparing with it dropped them.
    shareActivity(cfg, session, [
      { kind: "message", text: sayOnce(session, transcriptText(input, tool)) },
      { kind: "step", text: now },
    ]);
    const ctx = await postToolResult(input, cfg, session, tool);
    return coordination.onToolDone(input, (await shellWritesAfter(input, cfg, session, tool)) || ctx, { cfg, session, tool });
  }
  if (event !== "PreToolUse") return null;
  // An agent can work with no prompt typed: Codex goals and `/loop` continue on
  // their own after a Stop, so their last status says idle while they run tools.
  // A tool call means it is working; say so, and keep the status from expiring.
  // A window from before this hook has a task file but no state file yet.
  await refreshToolStatus(input, cfg, session, tool, activityStep(input, tool), workspaceFor);
  // Plugins report every tool call for activity; only edits from tools Memro guards claim files.
  // They can't block a call either, so their urgent messages arrive at the next prompt.
  if (input.status_only) return null;
  // An urgent message (#366) stops this one tool call so the agent reads it first.
  const urgent = await urgentMessages(cfg, session);
  if (urgent.length) {
    return deny(`URGENT ${urgent.length > 1 ? "messages" : "message"} via Memro (you are ${session}). Read before you continue; ` +
      `then retry this step or change course:\n${messageLines(urgent)}\nTo reply: npx memro-cli send <from> "<reply>" --from ${session}`);
  }
  if (MEMRO_MEMORY.test(input.tool_name || "")) {
    // The MCP server can't see the folder, so the hook names the project: recall
    // then finds this project's and global memories, never another project's.
    const project = projectOf(input.cwd, session);
    const saving = /__remember(?:_with_context)?$/.test(input.tool_name);
    return project || saving ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
      updatedInput: { ...input.tool_input, ...(project && { project_id: project }), ...(saving && { holder_session: session }) } } } : null;
  }
  const ownerDeny = await coordination.onToolStart(input, { cfg, session, tool });
  if (ownerDeny) return ownerDeny;
  if (MEMRO_COORDINATION.test(input.tool_name || "")) {
    // Make the window, not the tool, the holder of what it claims through
    // MCP, so those claims and the hook's are one holder.
    const updatedInput = { ...input.tool_input, holder_session: session };
    // MCP leases can outlive synced presence. Carry the same host as the
    // lifecycle card without disclosing a local path or changing the resource.
    if (input.tool_name === "mcp__memro__claim_task" && !machineOf(updatedInput.intent || "")) {
      updatedInput.intent = tagged(updatedInput.intent || "", "memro-machine:" + os.hostname());
    }
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput } };
  }
  const command = commandOf(input);
  writeResolution(session, resolutionBefore(command, input.cwd, input.tool_use_id, session));
  const warnings = ruleWarnings(input, tool, session);
  if (command) for (const invocation of coordination.gitCommandSegments(command, input.cwd)) {
    const { command: gitCommand, cwd: segmentCwd, words: originalWords, gitIndex } = invocation;
    const words = originalWords.slice(gitIndex);
    const gitArgs = words.slice(1);
    let commandIndex = 0;
    while (commandIndex < gitArgs.length && gitArgs[commandIndex].startsWith("-")) {
      const option = gitArgs[commandIndex++];
      if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(option)) commandIndex++;
    }
    if (!GIT_WIPES.test(`git ${gitArgs.slice(commandIndex).join(" ")}`)) continue;
    const c = words.indexOf("-C");
    const gitCwd = c >= 0 && words[c + 1] ? path.resolve(segmentCwd, words[c + 1].replace(/^["']|["']$/g, "")) : segmentCwd;
    const operation = gitArgs[commandIndex] || "";
    const operationArgs = gitArgs.slice(commandIndex + 1);
    const forcedMove = operationArgs.some((arg) => ["-f", "--force", "--discard-changes", "--merge"].includes(arg));
    const checkoutRef = operationArgs.find((arg) => !arg.startsWith("-"));
    const checkoutBranch = operation === "checkout" && !operationArgs.includes("--") && checkoutRef
      && git(gitCwd, "rev-parse", "--verify", "--quiet", `${checkoutRef}^{commit}`);
    const branchMove = !forcedMove && (operation === "switch" || checkoutBranch);
    const status = git(gitCwd, "status", "--porcelain").split("\n").filter(Boolean);
    if (!status.length || (branchMove && status.every((entry) => entry.startsWith("??")))) continue;
    const sameCheckout = await othersHere(cfg, gitCwd, session);
    let holders = sameCheckout;
    let why = sameCheckout.map((holder) => holder.detail);
    if (operation === "restore") {
      const top = git(gitCwd, "rev-parse", "--show-toplevel");
      const paths = gitArgs.slice(commandIndex + 1).filter((w) => !w.startsWith("-")).map((w) => w.replace(/^["']|["']$/g, ""));
      const { claims = [] } = await call(cfg, "/coordination/active", undefined, session);
      const here = checkoutOf(gitCwd);
      const held = claims.filter((claim) => claim.session_id && claim.session_id !== session && normalizedCheckout(whereOf(claim.reason)) === normalizedCheckout(here) &&
        !claim.resource.startsWith("agents/") && paths.some((file) => {
          const resource = locate(path.resolve(gitCwd, file), gitCwd).resource;
          return claim.resource === resource || claim.resource.endsWith(`/${path.relative(top, path.resolve(gitCwd, file)).replace(/\\/g, "/")}`);
        }));
      holders = holderDetails(claims, held.map((claim) => ({ session: claim.session_id, detail: `${claim.session_id} (editing ${claim.resource})` })));
      why = holders.map((holder) => holder.detail);
    }
    if (why.length) {
      log({ tool, session, outcome: "git-deny", command: gitCommand.slice(0, 200), holders: holders.map(({ session, state }) => ({ session, state })) });
      const reason = branchMove
        ? `Memro: \`${gitCommand}\` would change the branch under other agents in this checkout: ${why.join("; ")}. Keep this checkout on its current branch until they finish, or ask the user.`
        : `Memro: \`${gitCommand}\` would throw away uncommitted changes in this checkout, and other agents work here: ${why.join("; ")}. Commit or revert only your own files by path instead (git add <your files> && git commit), or ask the user.`;
      return deny(reason);
    }
  }
  if (command && hasGitStage(command, input.cwd)) {
    const verdict = await commitCheck(cfg, command, input.cwd, session);
    if (verdict?.deny) {
      log({ tool, session, outcome: verdict.outcome || "commit-deny", resource: verdict.resource || "" });
      return deny(verdict.deny);
    }
    if (verdict?.warn) warnings.push(verdict.warn);
  }
  if (command) {
    const held = await scriptWritesHeld(cfg, input, session).catch(() => null);
    if (held) {
      log({ tool, session, resource: held.resource, outcome: "deny", holder: held.holder });
      return deny(`Memro: this command writes files, and it names ${held.resource}, which ${held.display} is editing (${held.doing}). ` +
        "Don't run it yet: do the rest of your task first, then retry. If the script doesn't write that file, edit what it does write " +
        `with your edit tool instead, so Memro can claim it. ${NAMES}`);
    }
    shellSnapshot(input, session);
  }
  const shell = command || coordination.shellCommand({ ...input, tool_input: {
    ...input.tool_input, command: input.tool_input?.command ?? input.tool_input?.cmd,
  } });
  const waits = [];
  for (const file of shell ? shellFiles(shell) : TOOLS[tool].files(input)) {
    const verdict = await claimFile(cfg, file, input.cwd, session, tool).catch((err) => {
      if (err instanceof CoordinatorError) {
        log({ tool, session, outcome: err.code }, true);
        return { deny: "Memro: edit paused because the file claim is unconfirmed. " + err.message };
      }
      if (err.status !== 429) throw err;
      log({ tool, session, resource: locate(file, input.cwd).resource, outcome: "busy" });
      return { deny: "Memro is busy (too many requests) and couldn't claim this file. Wait a few seconds, then retry this same edit. Don't stop or ask the user." };
    });
    if (verdict?.waitNotice) waits.push(verdict.waitNotice);
    if (verdict?.deny) return { ...deny(verdict.deny), ...(waits.length && { systemMessage: waits.join("\n") }) };
    if (verdict?.warn) warnings.push(verdict.warn);
    if (verdict?.note) warnings.push(verdict.note);
    const location = fileLocation(file, input.cwd);
    if (location.top) {
      const { resource } = location;
      const known = await memoriesAbout(cfg, session, location).catch(() => []);
      if (known.length) warnings.push(`Memro remembers this about ${resource}:\n${known.map((c) => `- ${c}`).join("\n")}`);
    }
  }
  // Read active work after claiming so simultaneous edits cannot both
  // miss each other. The optional checks never delay a denial.
  if (cfg.localOnly && process.env.MEMRO_FAST_CONFLICTS === "1" && !command && TOOLS[tool].files(input).length) {
    try {
      const { symbolWarnings, liveCallers } = await import("./symbol-conflicts.js");
      const active = await call(cfg, "/coordination/active", undefined, session, 300);
      const claims = active.claims || [];
      let live = [];
      try {
        const files = TOOLS[tool].files(input);
        const location = callerLocation(files, input.cwd);
        if (location) {
          const { liveDownloadCheck } = await import("./plan.js");
          const check = liveDownloadCheck(claims, session, location);
          if (check) warnings.push(check);
          live = await liveCallers(claims, session, location);
        }
      } catch { /* keep published evidence when the working tree is unavailable */ }
      warnings.push(...symbolWarnings(claims, session, live));
    } catch { /* advisory only, never change the claim decision */ }
  }
  if (!waits.length && !warnings.length) return null;
  return {
    ...(waits.length && { systemMessage: waits.join("\n") }),
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: [...waits, ...warnings].join("\n") },
  };
}

/** Memro's MCP coordination tools, as Claude Code and Codex name them. */
export const MEMRO_COORDINATION = /^mcp__memro__(claim_task|heartbeat_task|release_task|handoff_task|log_intent|pre_action_check)$/;
/** Memro's MCP memory tools, which take the project (ADR 0044). */
export const MEMRO_MEMORY = /^mcp__memro__(remember|remember_with_context|recall|recall_multi_session|search_temporal|get_recent_memories|mee_reason)$/;

// Git commands that throw away uncommitted work in the working tree, which in a
// shared checkout is every agent's work, not only the caller's.
const GIT_WIPES = /^(?:git\s+(?:-C\s+\S+\s+)?)(?:stash(?!\s+(?:list|show)\b)|reset\s+--hard|clean\s+-\w*f|restore\b|switch\b|checkout\s+(?:-f\b|--(?:force|discard-changes|merge)\b|--(?:\s|$)|\.(?=\s|$)|[^-\s]\S*(?=\s*$)))/;

/** Files a shell command writes or deletes: redirects, tee, sed -i, rm, touch,
 * and what cp, mv and ln write to.
 * shortcut: a heuristic, not a shell parser; paths with globs or variables go
 * unclaimed here, and scripts' writes are caught after the command instead
 * (shellWritesAfter). */
export function shellFiles(command = "") {
  const files = [];
  // Commands that carry free text (a message, a task brief, a PR comment) write
  // no files, and their text can hold quotes, > & | and newlines that would read
  // as writes. Ignore everything from the first one on (#271).
  const message = command.search(MESSAGE_COMMANDS);
  if (message >= 0) command = command.slice(0, message);
  // PowerShell here-strings can contain arbitrary source, including nested
  // quotes, redirection operators and commands. Keep the outer redirects.
  command = command.replace(/@(["'])[ \t]*\r?\n[\s\S]*?^\1@/gm, '""');
  // A heredoc's body is input to a command, not shell: its "> x" and words aren't writes.
  command = command.replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, "<<$2$3");
  // Inside quotes, > < ; | & and newlines are text (python -c 'a > b', awk '$1 > 3',
  // grep "a\|b"): hide them until the file names are picked out.
  command = command.replace(/"(?:[^"\\`]|[\\`][\s\S])*"|'[^']*'/g, (q) => q.replace(/[<>;|&\n]/g, (c) => QUOTED[c]));
  let dir = ""; // where a cd moved the command: "" not moved, null somewhere we can't know
  const at = (f) => (f = tilde(f), path.isAbsolute(f) || /^[A-Za-z]:[\\/]/.test(f) ? f : dir === null ? "" : dir ? path.join(dir, f) : f);
  for (const seg of command.split(/&&|\|\||[;|\n]/)) {
    const words = (seg.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
    for (const m of seg.matchAll(/(?:^|[^<>&=\d])>>?\s*("[^"]*"|'[^']*'|[^\s<>&]+)/g)) files.push(at(m[1]));
    const args = [];
    let into = ""; // cp/mv/ln -t DIR: the destination folder
    for (let i = 1; i < words.length; i++) {
      if (/^\d*(?:<|>>?)&?$/.test(words[i])) i++; // "< in", "2> err": the next word belongs to the redirect
      else if (words[i].startsWith("--target-directory=")) into = words[i].slice(19);
      else if (VALUE_OPTS[words[0]]?.includes(words[i])) { if (words[i] === "-t") into = words[i + 1] || ""; i++; } // touch -d "2 days ago": the value isn't a file
      else if (!words[i].startsWith("-") && !/[<>]/.test(words[i])) args.push(words[i]);
    }
    if (["tee", "rm", "touch"].includes(words[0])) files.push(...args.map(at));
    if (["cp", "mv", "ln"].includes(words[0])) {
      const dests = into ? args.map((a) => path.join(into, path.basename(a))) : args.length > 1 ? [args.at(-1)] : [];
      if (words[0] === "mv") files.push(...(into ? args : args.slice(0, -1)).map(at)); // mv also removes its sources
      files.push(...dests.map(at));
    }
    // sed -i [''] 'script' file…: the files are what follows the script.
    if (words[0] === "sed" && words.some((w) => /^-[a-zA-Z]*i/.test(w))) files.push(...args.filter((w) => w !== "").slice(1).map(at));
    if (words[0] === "cd") {
      const raw = args[0] || "", to = tilde(raw); // test raw: a Windows 8.3 home (RUNNER~1) has a ~ of its own
      dir = !raw || raw === "-" || /[$`*?]|^~[^\\/]/.test(raw) || dir === null ? null : path.isAbsolute(to) ? to : path.join(dir || ".", to);
    }
  }
  return files
    .map((f) => f.replace(/^(["'])(.*)\1$/, "$2").replace(/[\uE000-\uE005]/g, (c) => UNQUOTED[c]))
    // Quote marks, & | or a newline left in a name mean a fragment of quoted text,
    // not a file this reader can name.
    .filter((f) => f && !f.startsWith("/dev/") && !/[*?$`'"&|\n\r]/.test(f));
}
const MESSAGE_COMMANDS = /(?:^|[\s;&|(])(?:(?:npx\s+(?:-y\s+)?)?memro(?:-cli)?(?:@\S+)?\s+(?:send|task|claim|unclaim|plan|rules)\b|herdr\s+agent\s+prompt\b|gh\s+(?:issue|pr)\s+(?:comment|create|edit|review)\b)/;
// Options whose value is the next word, not a file.
const VALUE_OPTS = { touch: ["-d", "-t", "-r"], cp: ["-t", "-S"], mv: ["-t", "-S"], ln: ["-t", "-S"] };
const tilde = (p) => (p === "~" || /^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(1)) : p);
const QUOTED = { "<": "\uE000", ">": "\uE001", ";": "\uE002", "|": "\uE003", "&": "\uE004", "\n": "\uE005" };
const UNQUOTED = Object.fromEntries(Object.entries(QUOTED).map(([k, v]) => [v, k]));

// git add and git commit act on the whole index, not on the caller's own files:
// in a shared checkout they can sweep another session's uncommitted edits into
// this session's commit (anthropics/claude-code#88862: attribution lost, pushed).
const GIT_STAGES = /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|add|push)\b/;

function gitOperation(invocation) {
  const words = invocation.words;
  let index = invocation.gitIndex + 1;
  while (index < words.length && words[index].startsWith("-")) {
    const option = words[index++];
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(option)) index++;
  }
  return (words[index] || "").toLowerCase();
}

function hasGitStage(command, cwd) {
  return coordination.gitCommandSegments(command, cwd).some((invocation) => ["add", "commit", "push"].includes(gitOperation(invocation)));
}

/** The files a `git add` or `git commit` would stage or commit, as absolute paths, and
 * the folder git runs in (`-C <dir>` moves it). Paths, folders and patterns are resolved
 * by git itself, so `git add src/` and `git add *.js` match what git will take.
 * shortcut: reads the first add/commit in the command; `git commit <paths>` without `--`
 * is treated as committing the index. */
export function filesStaged(command, cwd) {
  const seg = command.split(/&&|\|\||[;|\n]/).find((x) => GIT_STAGES.test(x)) || "";
  const words = (seg.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
  const c = words.indexOf("-C");
  if (c >= 0 && words[c + 1]) cwd = path.resolve(cwd, words[c + 1]);
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (!top) return { files: [], cwd };
  const at = words.findIndex((w) => w === "commit" || w === "add");
  const rest = words.slice(at + 1);
  const dash = rest.indexOf("--");
  // Porcelain lines are "XY path" and the status columns can start with a space, so read them untrimmed.
  const changed = (specs = []) => {
    let out = "";
    try { out = execFileSync("git", ["status", "--porcelain", "--", ...specs], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }); } catch { /* not a repo */ }
    return out.split("\n").filter(Boolean).map((l) => path.join(top, l.slice(3).replace(/^.* -> /, "")));
  };
  const fromTop = (...args) => git(cwd, ...args).split("\n").filter(Boolean).map((f) => path.join(top, f.trim()));
  const specs = dash >= 0 ? rest.slice(dash + 1) : [];
  if (words[at] === "add") {
    const args = dash >= 0 ? specs : rest.filter((w) => !w.startsWith("-"));
    const everything = rest.some((w) => ["-A", "--all", "-u", "--update"].includes(w)) || args.includes(".");
    // Even -A/--update only applies to the supplied pathspecs when present.
    // Resolve those against Git's changed-file list so a directory doesn't
    // sweep in another held file elsewhere in the checkout.
    return { files: args.length ? changed(args) : everything ? changed() : [], cwd };
  }
  if (specs.length) return { files: changed(specs), cwd };
  const staged = fromTop("diff", "--cached", "--name-only");
  const all = rest.some((w) => w === "--all" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(w));
  return { files: all ? [...new Set([...staged, ...fromTop("diff", "--name-only")])] : staged, cwd };
}

export const normalizedCheckout = coordination.normalizedCheckout;

// A claim records intent. Only a successful write can supply the blob
// that must later appear in a commit made after the tool ran.
function confirmEdits(session, files, cwd) {
  const edits = readEdits(session);
  if (!edits.length) return;
  let changed = false;
  for (const file of files) {
    const { resource, checkout, top } = fileLocation(file, cwd);
    const edit = edits.find(e => e.resource === resource && e.checkout === checkout);
    if (!edit || !top) continue;
    const rel = resource.slice(resource.indexOf("/") + 1); // Git prefix handles path aliases.
    const base = edit.pending_base || git(top, "rev-parse", "--verify", "HEAD");
    delete edit.pending_base;
    const absolute = path.join(top, rel);
    let blob;
    try {
      // Git stores the link text, never the bytes at the destination.
      blob = fs.lstatSync(absolute).isSymbolicLink()
        ? execFileSync("git", ["hash-object", "--stdin"], { cwd: top, input: fs.readlinkSync(absolute, "buffer"), encoding: "utf8", timeout: 2000 }).trim()
        : git(top, "hash-object", "--", rel);
    } catch { continue; }
    if (base && blob) {
      Object.assign(edit, { base, blob, rel });
      changed = true;
    }
  }
  if (changed) writeEdits(session, edits);
}

function committedBlobs(dir, base) {
  const blobs = new Map();
  if (base === "HEAD") {
    for (const row of git(dir, "ls-tree", "-rz", "HEAD").split("\0")) {
      const tab = row.indexOf("\t");
      if (tab > 0) blobs.set(row.slice(tab + 1), row.slice(0, tab).split(" ")[2]);
    }
  } else {
    const diff = git(dir, "diff", "--raw", "--no-abbrev", "--no-renames", "-z", base, "HEAD", "--").split("\0");
    for (let i = 0; i + 1 < diff.length; i += 2) blobs.set(diff[i + 1], diff[i].split(" ")[3]);
  }
  return blobs;
}

/** Keep only ledger entries whose file is still changed on disk: a committed or
 * reverted file drops out, and so does one whose edit the user rejected. Run when the
 * turn ends, not at commit time, since a commit can still fail. */
function pruneEdits(session) {
  const edits = readEdits(session);
  if (!edits.length) return;
  const dirty = new Map(); // checkout -> Set of resources still changed
  const keep = edits.filter((e) => {
    if (!dirty.has(e.checkout)) {
      const dir = e.checkout.slice(0, e.checkout.lastIndexOf("@"));
      dirty.set(e.checkout, new Set(filesStaged("git add -A", dir).files.map((f) => locate(f, dir).resource)));
    }
    return dirty.get(e.checkout).has(e.resource);
  });
  if (keep.length === edits.length) return;
  // Only carry forward edits present in the commit. A rejected tool call
  // or a reverted file must not confer authorship.
  const committed = new Map();
  const authored = readEdits(session, authoredFile);
  for (const edit of edits) {
    if (keep.includes(edit) || !edit.base || !edit.blob || !edit.rel) continue;
    const key = edit.checkout + ":" + edit.base;
    if (!committed.has(key)) {
      const dir = edit.checkout.slice(0, edit.checkout.lastIndexOf("@"));
      committed.set(key, committedBlobs(dir, edit.base));
    }
    if (committed.get(key).get(edit.rel) === edit.blob) authored.push(edit);
  }
  if (authored.length) fs.writeFileSync(authoredFile(session), JSON.stringify(authored.slice(-500)), { mode: 0o600 });
  writeEdits(session, keep);
}

/** Refusal text when an add or commit would take files another live session in
 * this checkout edited and hasn't committed, or null. */
async function commitCheck(cfg, command, cwd, session) {
  const isPush = coordination.gitCommandSegments(command, cwd).some((invocation) => gitOperation(invocation) === "push");
  const staged = isPush ? filesPushed(command, cwd) : filesStaged(command, cwd);
  if (!staged.files.length) return null;
  const here = checkoutOf(staged.cwd);
  const mine = new Set(staged.files.map((f) => locate(f, staged.cwd).resource));
  const { claims = [] } = await call(cfg, "/coordination/active", undefined, session);
  const ended = coordination.endedSessions(claims);
  const liveClaims = claims.filter((c) => c.session_id && c.session_id !== session && !ended.has(c.session_id));
  if (!isPush && process.env.MEMRO_ALLOW_WIP_COMMIT !== "1") {
    const dir = path.join(memroHome(), ".memro", "hooks");
    const theirs = new Map();
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.startsWith("edits-") && n.endsWith(".json")); } catch { /* no ledgers */ }
    const own = path.basename(editsFile(session));
    for (const n of names) {
      if (n === own) continue;
      let list = [];
      try { list = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { continue; }
      const hit = list.filter((e) => normalizedCheckout(e.checkout) === normalizedCheckout(here) && mine.has(e.resource));
      if (hit.length) theirs.set(n.slice("edits-".length, -".json".length), hit);
    }
    const live = new Map(liveClaims.filter((c) => c.resource.startsWith("agents/")).map((c) => [c.session_id.replace(/[^\w-]/g, "_"), c]));
    const who = [...theirs].filter(([k]) => live.has(k)).map(([k, entries]) => {
      const worktree = entries[0].checkout.slice(0, entries[0].checkout.lastIndexOf("@"));
      return `${live.get(k).session_id} in ${worktree} (${entries.map((e) => e.resource).join(", ")})`;
    });
    if (who.length) return { deny: `Memro: git ${command.match(/\b(commit|add)\b/)?.[1]} would take files another live agent holds: ${who.join("; ")}. Their work would land in your commit under your name. Commit only your own files by path, and unstage theirs with git reset -q -- <file>. If the user wants them committed together, ask the user; a user-approved retry may set MEMRO_ALLOW_WIP_COMMIT=1.`, outcome: "wip-commit-refused", resource: [...mine].join(",").slice(0, 500) };
  }
  const overlaps = new Map();
  for (const c of liveClaims) {
    if (!c.resource.startsWith("agents/")) {
      const checkout = whereOf(c.reason);
      if (checkout && checkout !== here && mine.has(c.resource)) (overlaps.get(c.session_id) || overlaps.set(c.session_id, { files: new Set(), reason: c.reason }).get(c.session_id)).files.add(c.resource);
      continue;
    }
    if (whereOf(c.reason) === here) continue;
    const changed = filesOf(c.reason).filter((f) => mine.has(f));
    if (changed.length) (overlaps.get(c.session_id) || overlaps.set(c.session_id, { files: new Set(), reason: c.reason }).get(c.session_id)).files = new Set([...(overlaps.get(c.session_id)?.files || []), ...changed]);
  }
  if (!overlaps.size) return null;
  for (const [other, info] of overlaps) for (const resource of info.files) trackOverlap(session, staged.cwd, other, branchOf(info.reason), resource);
  const notes = [...overlaps].map(([other, info]) => {
    const branch = branchOf(info.reason);
    const pr = branch.match(/(?:^|[-_/])(?:pr-?|#)(\d+)(?:$|[-_/])/i)?.[1]
      || (branch ? (() => { try { return execFileSync("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "number", "--jq", ".[0].number"], { cwd: staged.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 900 }).trim(); } catch { return ""; } })() : "");
    const files = [...info.files].slice(0, 20);
    return `${pr && /^\d+$/.test(pr) ? `#${pr} ` : ""}${other}${branch ? ` on ${branch}` : ""} touches ${files.join(", ")}; rebase onto ${branch || "that branch"} before pushing`;
  });
  const verb = isPush ? "push" : /\bcommit\b/.test(command) ? "commit" : "add";
  const detail = notes.join("; ");
  if (isPush) log({ tool: "git", session, outcome: "push-overlap-warned", resource: [...mine].join(",").slice(0, 500), holder: [...overlaps.keys()].join(",").slice(0, 500), holders: holderDetails(liveClaims.filter((c) => overlaps.has(c.session_id))).map(({ session, state }) => ({ session, state })), term: detail.slice(0, 500) });
  return { warn: `Memro: this ${verb} overlaps active work in another checkout: ${detail}. Split the files so each branch owns separate work if rebasing would combine unrelated changes.` };
}

function filesPushed(command, cwd) {
  let dir = cwd || process.cwd(), words = [], foundPush = false;
  for (const invocation of coordination.gitCommandSegments(command, cwd || process.cwd())) {
    const args = invocation.words.map((word) => word.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_m, double, single) => double ?? single));
    const push = args.indexOf("push", invocation.gitIndex + 1);
    if (push < 0) continue;
    foundPush = true;
    words = args.slice(push + 1);
    const c = args.indexOf("-C", invocation.gitIndex + 1);
    cwd = c >= 0 && args[c + 1] ? path.resolve(invocation.cwd, args[c + 1]) : invocation.cwd;
    break;
  }
  if (!foundPush) return { files: [], cwd: dir };
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (!top) return { files: [], cwd };
  if (words.some((w) => ["--tags", "--all", "--mirror", "--follow-tags"].includes(w))) return { files: [], cwd };
  const positional = [];
  for (let i = 0; i < words.length; i++) {
    if (["-o", "--push-option", "--repo"].includes(words[i])) { i++; continue; }
    if (!words[i].startsWith("-")) positional.push(words[i]);
  }
  const remotes = git(cwd, "remote").split("\n").filter(Boolean);
  const remote = positional.length && remotes.includes(positional[0]) ? positional[0] : "";
  const refspecs = remote ? positional.slice(1) : positional;
  const upstream = git(cwd, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}");
  const specs = refspecs.length ? refspecs : [""];
  const committed = new Set();
  for (const spec of specs) {
    if (spec && !spec.includes(":")) {
      const tagRef = spec.startsWith("refs/tags/") ? spec : `refs/tags/${spec}`;
      if (git(cwd, "rev-parse", "--verify", tagRef)) continue;
    }
    const [sourceRaw, destinationRaw] = spec ? spec.replace(/^\+/, "").split(":", 2) : ["HEAD", ""];
    if (spec.includes(":") && !sourceRaw) continue;
    const source = sourceRaw || "HEAD";
    if (!git(cwd, "rev-parse", "--verify", source)) continue;
    const destination = destinationRaw || (spec ? sourceRaw : "");
    let base = upstream || defaultBranchRef(cwd);
    if (destination) {
      const remoteName = remote || upstream.split("/")[0] || "origin";
      const remoteRef = `${remoteName}/${destination.replace(/^refs\/heads\//, "")}`;
      if (git(cwd, "rev-parse", "--verify", remoteRef)) base = remoteRef;
    }
    for (const file of git(cwd, "diff", "--name-only", `${base}...${source}`).split("\n").filter(Boolean)) committed.add(file);
  }
  return { cwd, files: [...committed].map((f) => path.join(top, f)) };
}

function resolutionCommand(command) {
  for (const part of command.split(/&&|\|\||[;\n]/)) {
    const m = part.match(/\bgit\s+(?:(?:-C\s+(?:"[^"]+"|'[^']+'|\S+))\s+)?(merge|rebase|pull)\b([^;&|]*)/);
    if (!m) continue;
    const args = m[2] || "";
    if ((m[1] === "merge" || m[1] === "rebase") && /\s--(?:abort|skip)\b/.test(args)) return null;
    if (m[1] === "pull" && !/\s--rebase(?:\s|$)/.test(args)) continue;
    return m[1] === "pull" ? "rebase" : m[1];
  }
  return "";
}

function resolutionBefore(command, cwd, toolUseID, session) {
  const operation = resolutionCommand(command);
  if (!operation) return null;
  const changeDir = command.match(/\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  if (changeDir) cwd = path.resolve(cwd, changeDir[1] || changeDir[2] || changeDir[3]);
  const top = git(cwd, "rev-parse", "--show-toplevel");
  const branch = branchAt(cwd);
  const head = git(cwd, "rev-parse", "HEAD");
  if (!top || !branch || !head || !readOverlaps(session).some((x) => x.checkout === checkoutOf(top) && x.branch === branch)) return null;
  return { operation, top, branch, head, tool_use_id: toolUseID || "" };
}

function hasGitOperationMarker(top, marker) {
  const p = git(top, "rev-parse", "--git-path", marker);
  return Boolean(p && fs.existsSync(path.resolve(top, p)));
}

async function postToolResult(input, cfg, session) {
  if (input.tool_name !== "Bash") return null;
  const attempt = readResolution(session);
  writeResolution(session, null);
  if (!attempt || resolutionCommand(String(input.tool_input?.command || "")) !== attempt.operation
      || (attempt.tool_use_id && input.tool_use_id && attempt.tool_use_id !== input.tool_use_id)) return null;
  const top = git(input.cwd, "rev-parse", "--show-toplevel");
  const branch = branchAt(input.cwd);
  const head = git(input.cwd, "rev-parse", "HEAD");
  if (top !== attempt.top || branch !== attempt.branch || !head || head === attempt.head) return null;
  if (git(top, "diff", "--name-only", "--diff-filter=U") || hasGitOperationMarker(top, "MERGE_HEAD")
      || hasGitOperationMarker(top, "rebase-merge") || hasGitOperationMarker(top, "rebase-apply")) return null;
  const checkout = checkoutOf(top);
  const overlaps = readOverlaps(session);
  const resolved = overlaps.filter((x) => x.checkout === checkout && x.branch === branch);
  if (!resolved.length) return null;
  for (const x of resolved) log({ tool: "git", session, outcome: "overlap-resolved", resource: x.resource, holder: x.other, term: `${branch} ${attempt.operation} completed cleanly with ${x.otherBranch || x.other}` });
  writeOverlaps(session, overlaps.filter((x) => !resolved.includes(x)));
  return null;
}

// Commands whose writes shellFiles can't see: scripts, rsync and patch.
// shortcut: only these get the before/after look, to keep a git status off every ls.
const OPAQUE_WRITERS = /(?:^|[\s;&|(])(?:python3?|node|perl|ruby|deno|bun|php|rsync|patch)(?=\s|$)/;

const shellSnapFile = (session) => path.join(memroHome(), ".memro", "hooks", `shell-${session.replace(/[^\w-]/g, "_")}.json`);

/** Each changed file in the repo at `top`, as path -> "status mtime". */
function dirtyFiles(top) {
  let out = ""; // not git(): its trim would eat the leading space of " M file"
  try { out = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: top, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }); } catch { /* not a repo */ }
  const files = {};
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    if (/^[RC]/.test(entry)) i++; // a rename's old path follows it
    const file = path.join(top, entry.slice(3));
    let mtime = -1;
    try { mtime = fs.statSync(file).mtimeMs; } catch { /* deleted */ }
    files[file] = `${entry.slice(0, 2)} ${mtime}`;
  }
  return files;
}

/** The repos a command works in: the cwd's and those it cds into. */
function commandRepos(command, cwd) {
  const dirs = [cwd, ...[...command.matchAll(/(?:^|[\s;&|(])cd\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g)].map((m) => path.resolve(cwd, tilde(m[1].replace(/^(["'])(.*)\1$/, "$2"))))];
  return [...new Set(dirs.map((d) => git(d, "rev-parse", "--show-toplevel")).filter(Boolean))];
}

/** Before a script runs: note what is already changed, to tell its writes apart afterwards. */
export function shellSnapshot(input, session) {
  const command = commandOf(input);
  // A snapshot left by a command that was refused must not be read after this one.
  if (!OPAQUE_WRITERS.test(command)) return fs.rmSync(shellSnapFile(session), { force: true });
  const repos = Object.fromEntries(commandRepos(command, input.cwd).map((top) => [top, dirtyFiles(top)]));
  try {
    fs.mkdirSync(path.dirname(shellSnapFile(session)), { recursive: true });
    fs.writeFileSync(shellSnapFile(session), JSON.stringify({ id: input.tool_use_id || "", repos }));
  } catch { /* no after-check this time */ }
}

// Code that writes files, in the scripts OPAQUE_WRITERS covers.
const SCRIPT_WRITES = /\bopen\([^)]*,\s*f?["'][^"']*[wax+]|write_(?:text|bytes)\(|shutil\.(?:copy|move)|os\.(?:replace|rename|remove|unlink)\(|(?:write|append)File(?:Sync)?\(|createWriteStream|\b(?:rm|unlink|rename|copyFile)(?:Sync)?\(|File\.write|\bperl\s+-\w*i|\brsync\b|\bpatch\b/;

/** Before a script that writes runs: the file it names that another agent in
 * this checkout is editing, as a refusal. Nothing is claimed here, since the
 * script may only read some of the files it names; shellWritesAfter claims
 * what it did change. */
export async function scriptWritesHeld(cfg, input, session) {
  const command = commandOf(input);
  if (!OPAQUE_WRITERS.test(command) || !SCRIPT_WRITES.test(command)) return null;
  const dirs = [input.cwd, ...[...command.matchAll(/(?:^|[\s;&|(])cd\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g)].map((m) => path.resolve(input.cwd, tilde(m[1].replace(/^(["'])(.*)\1$/, "$2"))))];
  const named = new Set();
  for (const name of new Set(command.match(/[\w~./-]*\w\.\w+/g) || [])) {
    for (const dir of dirs) {
      const file = path.resolve(dir, tilde(name));
      if (fs.existsSync(file) && fs.statSync(file).isFile()) named.add(file);
    }
  }
  if (!named.size) return null;
  const { claims = [] } = await call(cfg, "/coordination/active", undefined, session);
  for (const file of named) {
    const { resource, checkout } = locate(file, input.cwd);
    const held = claims.find((c) => c.resource === resource && c.session_id !== session && whereOf(c.reason) === checkout);
    if (held) return { resource, holder: held.session_id, display: oneLine(held.holder || held.session_id), doing: untagged(held.reason) };
  }
  return null;
}

/** After a script ran: claim the files it changed. They are written already, so
 * one held by another agent can't be refused, only reported, for the agent to check. */
export async function shellWritesAfter(input, cfg, session, tool) {
  if (!commandOf(input)) return null;
  let snap;
  try { snap = JSON.parse(fs.readFileSync(shellSnapFile(session), "utf8")); fs.rmSync(shellSnapFile(session)); } catch { return null; }
  if (snap.id && input.tool_use_id && snap.id !== input.tool_use_id) return null;
  const command = commandOf(input);
  const notes = [];
  for (const [top, before] of Object.entries(snap.repos || {})) {
    for (const [file, now] of Object.entries(dirtyFiles(top))) {
      // Another agent in this checkout may have saved files meanwhile: only the ones the command names are its own.
      if (before[file] === now || !command.includes(path.basename(file))) continue;
      const verdict = await claimFile(cfg, file, top, session, tool, { wait: false }).catch(() => null);
      if (!verdict?.deny) {
        confirmEdits(session, [file], top);
        continue;
      }
      log({ tool, session, resource: verdict.resource, outcome: "unclaimed-write", holder: verdict.holder });
      notes.push(`Memro: this command changed ${verdict.what}, which ${verdict.display} is editing, without a claim. ` +
        `Check \`git -C "${top}" diff -- ${posix(path.relative(top, file))}\`: if it overwrote their work, put theirs back. ` +
        "Edit files another agent may hold with your edit tool, so Memro can claim them first.");
    }
  }
  return notes.length ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notes.join("\n") } } : null;
}

/** Other agents with work in the checkout at `cwd`: who holds files there, or
 * has its status there (an idle agent's uncommitted edits are still on disk). */
async function othersHere(cfg, cwd, session) {
  const here = checkoutOf(cwd);
  const { claims = [] } = await call(cfg, "/coordination/active", undefined, session);
  const ended = coordination.endedSessions(claims);
  const others = claims.filter((c) => c.session_id !== session && !ended.has(c.session_id) && normalizedCheckout(whereOf(c.reason)) === normalizedCheckout(here));
  const who = new Map();
  for (const c of others) {
    const s = who.get(c.session_id) || who.set(c.session_id, []).get(c.session_id);
    s.push(c.resource.startsWith("agents/") ? untagged(c.reason) : `editing ${c.resource}`);
  }
  return holderDetails(others, [...who].map(([s, what]) => ({ session: s, detail: `${s} (${what.join(", ")})` })));
}

function holderDetails(claims, holders) {
  if (!holders) holders = [...new Set(claims.map((claim) => claim.session_id).filter(Boolean))].map((session) => ({ session, detail: session }));
  const newest = new Map();
  for (const claim of claims) {
    const session = claim.session_id;
    if (!session) continue;
    const at = Date.parse(claim.heartbeat_at || "") || 0;
    const agent = String(claim.resource || "").startsWith("agents/");
    const previous = newest.get(session);
    if (!previous || (agent && !previous.agent) || (agent === previous.agent && at >= previous.at)) newest.set(session, { claim, at, agent });
  }
  return holders.map((holder) => {
    const claim = newest.get(holder.session)?.claim;
    let status = claim?.status;
    if (!status || typeof status !== "object") {
      const text = claim?.reason || claim?.intent || "";
      try { status = JSON.parse(text); } catch { status = {}; }
    }
    const state = status?.state || String(claim?.reason || claim?.intent || "").match(/^\w+/)?.[0] || "unknown";
    return { ...holder, state };
  });
}

const checkoutOf = (cwd = process.cwd()) => locate(path.join(cwd, "_"), cwd).checkout;

// Where events are reported, and reports still in flight (main waits for them).
let reportTo = null;
const reports = [];

/** Append one coordination event to ~/.memro/hooks/log.jsonl, for `memro`
 * and the benchmark to count waits and refusals, and report it to Memro so the
 * apps show conflicts from every machine. Never fails the hook. */
function log(event, localOnly = false) {
  try {
    fs.mkdirSync(path.join(memroHome(), ".memro", "hooks"), { recursive: true });
    appendLog(path.join(memroHome(), ".memro", "hooks", "log.jsonl"), JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n");
  } catch { /* logging is best effort */ }
  if (localOnly || !reportTo) return;
  const { session, tool, outcome, resource = "", holder = "", command, term } = event;
  reports.push(call(reportTo, "/coordination/events", { events: [{ session, tool, outcome, resource, holder, detail: command || term || "" }] }, session).catch(() => {}));
}

/** Wait for event reports still in flight, so a short-lived hook doesn't drop them. */
export const flushReports = () => Promise.allSettled(reports.splice(0));

function fileHolder(claim) {
  const holder = claim.display || claim.holder_session || claim.holder || "another agent";
  const task = untagged(claim.intent) || "task unspecified";
  return oneLine(`${holder} (${task})`);
}

// stdout must remain a single hook response. Also return the outcome in
// that response for hosts that buffer or hide a successful hook's stderr.
function waitProgress(message) {
  const line = "Memro: " + message;
  process.stderr.write(line + "\n");
  return line;
}

/** Claim one file, optionally waiting for a same-checkout hold. */
async function claimFile(cfg, file, cwd, session, tool, { wait = true } = {}) {
  const { resource, checkout, top, repo, remote } = fileLocation(file, cwd);
  // The claim's metadata describes the session cwd, even for an edit in a
  // different repo. Reuse the file's origin only for a matching checkout root.
  const atRoot = top && path.resolve(cwd || process.cwd()) === path.resolve(top);
  const origin = atRoot ? remote : git(cwd, "remote", "get-url", "origin");
  const repoID = remoteIdentity(origin);
  const name = nameFromOrigin(origin, () => atRoot ? repo : repoOf(cwd));
  sessionRepoIDs.set(session, repoID);
  sessionRepoNames.set(session, name);
  const claim = () => call(cfg, "/coordination/claim", {
    resource,
    repo_id: repoID,
    repo_name: name,
    session_id: session,
    intent: tagged(`${TOOLS[tool].name} editing ${path.basename(file)}`, checkout),
    hook_probe: true, // Only this hook knows whether a refusal really blocks the edit.
    ttl_seconds: holdSeconds(),
  });
  // shortcut: a claim made through the MCP tools can't be told apart from this
  // window's own, so it never blocks; drop this once the MCP URL carries a
  // per-window session.
  const ours = (r) => r.granted || r.holder_session === tool;
  let r = await claim();
  // Same checkout: wait in line for the holder's turn to end.
  const waited = wait && !ours(r) && whereOf(r.intent) === checkout ? waitMs() : 0;
  let waitNotice;
  if (waited > 0 && Number.isFinite(waited)) {
    const name = oneLine(resource);
    const holder = fileHolder(r);
    const limit = `${waited / 1000}s`;
    const start = Date.now();
    log({ tool, session, resource, outcome: "waiting", holder: r.holder_session || r.holder, term: r.holder_mode });
    waitProgress(`Waiting up to ${limit} for ${name} held by ${holder}.`);
    try {
      while (!ours(r) && whereOf(r.intent) === checkout) {
        const remaining = start + waited - Date.now();
        if (remaining <= 0) break;
        await new Promise(done => setTimeout(done, Math.min(POLL_MS, remaining)));
        r = await claim();
      }
    } catch (err) {
      waitProgress(`Wait interrupted for ${name} held by ${holder} (limit ${limit}).`);
      throw err;
    }
    const elapsed = `${(Date.now() - start) / 1000}s`;
    if (ours(r)) {
      log({ tool, session, resource, outcome: "waited" });
      waitNotice = waitProgress(`Acquired ${name} from ${holder} after ${elapsed} (limit ${limit}).`);
    } else if (whereOf(r.intent) !== checkout) {
      waitNotice = waitProgress(`Wait ended for ${name} after ${elapsed} (limit ${limit}). ${holder} no longer holds it here.`);
    } else {
      waitNotice = waitProgress(`Timed out waiting for ${name} held by ${fileHolder(r)} after ${elapsed} (limit ${limit}).`);
    }
  }
  if (ours(r)) {
    const touched = readTouched(session);
    const previous = touched.find(item => touchedResource(item) === resource);
    if (r.handoff_id && r.lease_id) {
      const offer = { resource, lease_id: r.lease_id, handoff_ack: r.handoff_id };
      writeTouched(session, [...touched.filter(item => touchedResource(item) !== resource), offer]);
    } else if (previous?.lease_id && r.lease_id && previous.lease_id !== r.lease_id) {
      writeTouched(session, [...touched.filter(item => touchedResource(item) !== resource), resource]);
    } else if (!previous) writeTouched(session, [...touched, resource]);
    const edits = readEdits(session);
    const edit = edits.find(e => e.resource === resource && e.checkout === checkout) || { resource, checkout };
    // The tool may write and commit before PostToolUse. Its starting
    // revision must be captured here, before the write is allowed.
    edit.pending_base = git(checkout.slice(0, checkout.lastIndexOf("@")), "rev-parse", "--verify", "HEAD");
    if (!edits.includes(edit)) edits.push(edit);
    writeEdits(session, edits);
    const note = r.handoff_summary;
    if (note && !note.startsWith(`${session} `) && !note.startsWith(`${session}:`) && firstSighting(session, `${resource} ${r.handoff_id || note}`)) {
      return { waitNotice, note: `Memro: the last change to ${resource} was by ${note} ${NAMES}` };
    }
    return waitNotice ? { waitNotice } : null;
  }

  const what = r.holder_resource && r.holder_resource !== resource ? `${resource} (inside ${r.holder_resource})` : resource;
  const holder = r.holder_session || r.holder || "another agent";
  const theirs = whereOf(r.intent);
  const doing = r.intent ? ` (${untagged(r.intent)})` : "";
  if (theirs && theirs !== checkout) {
    log({ tool, session, resource, outcome: "cross-checkout-open", holder });
    return waitNotice ? { waitNotice } : null;
  }
  if (wait) log({ tool, session, resource, outcome: "deny", holder, term: r.holder_mode });
  return {
    resource, what, holder, display: r.display || holder, waitNotice,
    // Benchmark agents told "ask the user" stopped and lost the task; the file
    // is usually free again within a minute or two.
    deny: `Memro: ${what} is being changed by ${r.display || holder}${doing}${waitNotice ? `, and was still held after waiting ${waited / 1000}s` : ""}. ` +
    "It frees up as soon as that agent stops editing it. Don't stop or ask the user yet: do the rest of your task first, " +
    "then retry this same edit (re-read the file first, since it may have changed). " +
    `Only if it is still refused after several retries, message the holder (npx memro-cli send ${holder} "<message>" --from ${session}) or tell the user. ${NAMES}`,
  };
}

async function notifyConflictPair(cfg, session, other, resource, cwd, tool) {
  if (!other || other === session) return null;
  const active = await call(cfg, "/coordination/active", undefined, session).catch(() => ({ claims: [] }));
  const status = (active.claims || []).find((c) => c.session_id === other && c.resource === `agents/${other}`);
  const branch = branchOf(status?.reason || "");
  trackOverlap(session, cwd, other, branch, resource);
    const pr = branch.match(/(?:^|[-_/])(?:pr-?|#)(\d+)(?:$|[-_/])/i)?.[1]
    || (branch ? (() => { try { return execFileSync("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "number", "--jq", ".[0].number"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 900 }).trim(); } catch { return ""; } })() : "");
  const message = `${session} on ${os.hostname()}, branch ${branch || "unknown"}, is also changing ${resource}. Coordinate: one of you should rebase on the other, or split the work.`;
  const result = await call(cfg, "/coordination/conflict-notice", {
    resource, other_session: other, message, session_id: session, tool,
  }, session).catch(() => null);
  return { branch, pr: pr && /^\d+$/.test(pr) ? pr : "", notified: result?.notified === true };
}

export async function main(stdin = process.stdin, stdout = process.stdout) {
  // Hooks only read the checkout. A Git call stopped at its timeout must not
  // leave a lock that blocks the user's own Git.
  process.env.GIT_OPTIONAL_LOCKS ??= "0";
  let text = "";
  for await (const chunk of stdin) text += chunk;
  try {
    if (process.argv[2] === "--memro-conflict-worker") {
      const [, , , cwd, session, tool = "claude-code", lockFile = ""] = process.argv;
      try {
        const cfg = loadConfig();
        if (cfg) {
          await coordination.runCloudConflictWorker({ cwd, session, cfg });
          // A detached scan may finish after an approval, stop or session end.
          const current = readState(session);
          if (current.state === "working") {
            // A detached refresh belongs to the original work, not a new turn.
            await postStatus(cfg, session, "working", repoOf(cwd), readTask(session), cwd, tool,
              { eventAt: current.event_at_ms }).catch(() => {});
          }
        }
      } catch (error) {
        coordination.debugFailure("conflict-worker", error?.message || String(error));
      } finally {
        if (lockFile) fs.rmSync(lockFile, { force: true });
      }
    } else {
      const raw = JSON.parse(text);
      // For native adapters the hook process is our earliest clock. Reading
      // stdin or loading modules may take longer for one event than the next.
      raw.memro_event_at_ms ??= Math.trunc(performance.timeOrigin);
      const cfg = loadConfig();
      if (cfg && process.argv[3] === "--messages-only") cfg.messagesOnly = true;
      if (cfg && process.argv[3] === "--no-inbox") cfg.noInbox = true;
      const out = await run(raw, cfg, process.argv[2] || "claude-code");
      if (out) stdout.write(JSON.stringify(out) + "\n");
    }
  } catch {
    // fail open: see the top of this file
  }
  await flushReports();
}

// realpath: import.meta.url is resolved, argv[1] isn't, so a symlinked path (macOS /tmp, a linked home) skipped main() and allowed every edit.
if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] || ".")).href) await main();
