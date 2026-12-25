// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Memro coordination for OpenCode: runs the same hook as Claude Code and Codex
// (~/.memro/hooks/memro-hook.mjs, from memro-cli's src/hook.js) on OpenCode's
// plugin events. `memro connect` copies it to OpenCode's plugins folder.
//
// OpenCode can refuse a tool by throwing from tool.execute.before. Memro inbox
// messages appear as synthetic text on the next submitted prompt.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOOK = path.join(process.env.MEMRO_HOME || os.homedir(), ".memro", "hooks", "memro-hook.mjs");
const NODE = "node"; // `memro connect` puts this machine's Node here

/** Run the hook with a Claude Code-shaped event; its reply, or null on any failure. */
function hook(event) {
  // Stamp the event before process startup can reorder two callbacks.
  event.memro_event_at_ms = Date.now();
  return new Promise((done) => {
    try {
      const child = spawn(fs.existsSync(NODE) ? NODE : "node", [HOOK, "opencode"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      let out = "";
      const timer = setTimeout(() => child.kill(), 90_000);
      child.stdout.on("data", (d) => { out += d; });
      child.on("error", () => {
        clearTimeout(timer);
        done(null);
      });
      child.stdin.on("error", () => done(null));
      child.on("close", () => {
        clearTimeout(timer);
        try { done(JSON.parse(out || "null")); } catch { done(null); }
      });
      child.stdin.end(JSON.stringify(event));
    } catch {
      done(null);
    }
  });
}

/** OpenCode's tool call as the hook sees it, or null for tools it ignores. */
function toolEvent(tool, args = {}) {
  if (/^(bash|powershell|pwsh|shell)$/i.test(tool)) return { tool_name: tool === "bash" ? "Bash" : tool,
    tool_input: { command: args.command ?? args.script ?? args.cmd, ...(args.workdir && { workdir: args.workdir }) } };
  if (tool === "patch" || tool === "apply_patch") return { tool_name: "apply_patch", tool_input: { command: args.patchText || args.patch || "" } };
  if (["edit", "write", "multiedit"].includes(tool)) return { tool_name: "Edit", tool_input: { file_path: args.filePath || args.file_path || args.path } };
  return null;
}

async function beforeTool(directory, sessionID, tool, args, client) {
  if (!sessionID) return;
  const call = toolEvent(tool, args) ?? { tool_name: tool, status_only: true };
  const r = await hook({ hook_event_name: "PreToolUse", session_id: sessionID, cwd: directory, ...call });
  if (r?.gitWarning) {
    try { Promise.resolve(client?.tui?.showToast?.({ body: { message: r.gitWarning, variant: "warning" } })).catch(() => {}); }
    catch { /* The next prompt also carries the warning. */ }
  }
  if (r?.hookSpecificOutput?.permissionDecision === "deny") throw new Error(r.hookSpecificOutput.permissionDecisionReason);
}

async function afterTool(directory, sessionID, tool, args, result, error) {
  const call = toolEvent(tool, args);
  if (!sessionID || !call?.tool_input.command || call.tool_name === "apply_patch") return;
  await hook({ hook_event_name: "PostToolUse", session_id: sessionID, cwd: directory, ...call,
    tool_response: result?.output ?? result?.content, exit_code: result?.metadata?.exit,
    is_error: !!error || !!result?.error });
}

async function submit(directory, sessionID, prompt) {
  if (!sessionID) return "";
  const result = await hook({ hook_event_name: "UserPromptSubmit", session_id: sessionID, cwd: directory, prompt });
  return result?.inbox ?? "";
}

const lifecycle = { "session.created": "SessionStart", "session.idle": "Stop", "session.deleted": "SessionEnd" };

async function lifecycleEvent(directory, event, info) {
  const name = lifecycle[event];
  const sessionID = info?.sessionID ?? info?.id;
  if (!name || !sessionID || (name === "SessionStart" && info.parentID)) return;
  // OpenCode reads the inbox on prompts. A stop must leave messages queued.
  await hook({ hook_event_name: name, session_id: sessionID, cwd: info.directory || directory, stop_hook_active: true });
}

// OpenCode V1 loads the exported function as a plugin.
export const MemroPlugin = async ({ directory, client }) => ({
  "tool.execute.before": (input, output) => beforeTool(directory, input.sessionID, input.tool, output.args, client),
  "tool.execute.after": (input, output) => afterTool(directory, input.sessionID, input.tool, input.args, output),
  "chat.message": async (input, output) => {
    const prompt = (output.parts || []).filter((p) => p.type === "text" && !p.synthetic).map((p) => p.text).join("\n");
    const text = await submit(directory, input.sessionID, prompt);
    if (!text || !output.message?.id || !Array.isArray(output.parts)) return;
    const id = "prt_" + Date.now().toString(16).padStart(12, "0") + randomBytes(8).toString("hex");
    output.parts.push({ id, sessionID: input.sessionID, messageID: output.message.id, type: "text", text, synthetic: true });
  },
  event: ({ event }) => lifecycleEvent(directory, event.type, event.properties?.info ?? event.properties),
});

// The V2 entrypoint reuses the same transport and event handlers.
Object.assign(MemroPlugin, { toolEvent, beforeTool, afterTool, submit, lifecycleEvent });
