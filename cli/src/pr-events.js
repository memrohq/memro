// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// PR activity is data, never an instruction. Only canonical GitHub links,
// a fixed action and a revision fingerprint cross the inbox boundary.
import { createHash } from "node:crypto";
import { readState, writeState } from "./status.js";
import { shellCommand, gitCommandSegments } from "./conflicts.js";

const LINK = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\b/;
const PREFIX = "inbox/memro-pr/";
const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 24);
const SNAPSHOT_FALLBACK = new Set(["cursor", "opencode", "gemini-cli", "antigravity"]);
export const usesPRSnapshots = (tool) => SNAPSHOT_FALLBACK.has(tool);

function mutation(input) {
  const args = input.tool_input || {};
  const command = shellCommand({ ...input, tool_input: { ...args, command: args.command ?? args.cmd } });
  const gh = command.match(/(?:^|&&|\|\||[;\n])\s*(?:&\s*)?gh(?:\.exe)?\s+pr\s+(create|edit|merge|ready|update-branch)\b([^\n;&|]*)/i);
  const mcp = /(?:^|__)(create|update|merge)_pull_request$/i.exec(input.tool_name || "");
  const operation = (gh?.[1] || mcp?.[1] || "").toLowerCase();
  if (operation) {
    const tail = gh?.[2] || "";
    if (/\s--(?:auto|disable-auto|dry-run)\b/.test(tail)) return null;
    const repo = tail.match(/\s(?:-R|--repo)[= ]+([\w.-]+\/[\w.-]+)\b/)?.[1]
      || (args.owner && args.repo ? args.owner + "/" + args.repo : "");
    if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
    const target = tail.trim().split(/\s/)[0].replace(/^["']|["']$/g, "");
    const number = String(args.pull_number ?? args.pullNumber ?? target);
    return { action: operation === "create" ? "opened" : operation === "merge" ? "merged" : "updated",
      repo, selector: /^\d+$/.test(number) || number.match(LINK)?.[0] === number ? number : "" };
  }
  if (/\bgit\b/i.test(command)) {
    const push = gitCommandSegments(command, input.cwd).find((part) => part.words[part.gitIndex + 1] === "push");
    if (push && !/\s(?:--dry-run|-n|--delete|--tags)\b/.test(command)) {
      return { action: "updated", push: true, cwd: push.cwd };
    }
  }
  return null;
}

function view(change, cwd, run) {
  if (!run) return null;
  const args = ["pr", "view"];
  if (change.selector) args.push(change.selector);
  if (change.repo) args.push("--repo", change.repo);
  args.push("--json", "url,state,updatedAt,headRefOid");
  try {
    const raw = run("gh", args, { cwd: change.cwd || cwd, windowsHide: true, encoding: "utf8",
      env: { ...process.env, GH_PROMPT_DISABLED: "1" }, stdio: ["ignore", "pipe", "ignore"], timeout: 900, maxBuffer: 8192 });
    const row = JSON.parse(raw);
    if (!row.url || row.url.match(LINK)?.[0] !== row.url) return null;
    return { url: row.url, state: row.state, revision: hash(row.updatedAt + "/" + row.headRefOid) };
  } catch { return null; }
}

// Metadata edits still generate notices but do not establish ownership.
export function ownedPRs(previous = [], change) {
  if (!change || !(change.push || change.action === "opened" || change.action === "merged")) return previous;
  return [...new Set([change.url, ...previous])].slice(0, 10);
}

function event({ action, push }, url, revision) {
  const id = hash([action, url, action === "updated" ? revision : ""].join("/"));
  return { action, url, id, ...(push && { push: true }) };
}

// Older registrations can lack post hooks. Discard their pending snapshot
// when a definitive result arrives, including failures.
// A prompt or ordinary tool with no pending mutation never runs gh.
export function observePR(input, tool, session, run) {
  const type = input.hook_event_name;
  const beforeOnly = usesPRSnapshots(tool) && (type !== "PostToolUse" || input.result_unknown);
  if (!beforeOnly && type !== "PostToolUse") return null;
  if (beforeOnly) {
    if (!["PreToolUse", "PostToolUse", "Stop", "UserPromptSubmit"].includes(type)) return null;
    const state = readState(session);
    const pending = state.pending_pr;
    const next = type === "PreToolUse" && mutation(input);
    if (!pending && !next) return null;
    const after = pending && pending.cwd === input.cwd && Date.now() - pending.at < 600000
      ? view(pending.change, input.cwd, run) : null;
    writeState(session, { ...state, pending_pr: next ? { change: next, cwd: input.cwd, at: Date.now(),
      before: view(next, input.cwd, run) } : null });
    if (!after || after.revision === pending.before?.revision) return null;
    const action = pending.change.action;
    if (action === "opened" && (pending.before || after.state !== "OPEN")) return null;
    if (action !== "opened" && pending.before?.url !== after.url) return null;
    if (action === "merged" && after.state !== "MERGED") return null;
    return event(pending.change, after.url, after.revision);
  }

  if (usesPRSnapshots(tool)) {
    const state = readState(session);
    if (state.pending_pr) writeState(session, { ...state, pending_pr: null });
  }
  const change = mutation(input);
  if (!change) return null;
  const result = input.tool_response ?? input.tool_result ?? input.output;
  const output = typeof result === "string" ? result : JSON.stringify(result ?? {});
  const code = input.exit_code ?? input.exitCode ?? result?.exit_code ?? result?.exitCode
    ?? output.match(/^Process exited with code (-?\d+)/m)?.[1];
  if (input.is_error || input.error || result?.is_error || result?.isError || result?.success === false
    || (code != null && Number(code) !== 0) || (result?.session_id && code == null)) return null;
  if (result == null && code == null) return null;
  const link = output.match(LINK)?.[0];
  if (change.action === "opened" && link) return event(change, link);
  if (change.action === "opened" && code == null) return null;
  if (change.push && /everything.up.to.date/i.test(output)) return null;
  const row = view(change, input.cwd, run);
  if (row) {
    if (change.action === "merged" ? row.state !== "MERGED" : row.state !== "OPEN") return null;
    return event(change, row.url, row.revision);
  }
  if (!link || change.push || (change.action === "merged" && !result?.merged && !/\bmerged\b/i.test(output))) return null;
  return event(change, link, input.tool_use_id || input.call_id || hash(output));
}

export function prIntent(change, session) {
  return { session_id: session, resource: PREFIX + change.id, ttl_seconds: 7200,
    intent: change.action + " " + change.url };
}

// Both cloud active-work and local sync carry inbox intents. Keep this
// broadcast separate from targeted inboxes so it cannot restart a turn.
export function prNotices(messages, session, first) {
  const lines = [];
  for (const item of messages) {
    if (item.session_id === session || !item.resource?.startsWith(PREFIX)) continue;
    const id = item.resource.slice(PREFIX.length);
    const [action, url] = String(item.intent).split(" ");
    if (!/^[a-f0-9]{24}$/.test(id) || !["opened", "updated", "merged"].includes(action)
        || !url || url.match(LINK)?.[0] !== url || item.intent !== action + " " + url) continue;
    if (first(session, "pr/" + id)) lines.push("Memro: PR " + action + " " + url);
    if (lines.length === 10) break;
  }
  return lines.join("\n");
}
