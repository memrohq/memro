import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "../src/child.js";
import { installHookFiles } from "../src/clients.js";

const tools = [
  {
    id: "claude-code", start: (s, cwd) => ({ hook_event_name: "SessionStart", session_id: s, cwd }),
    prompt: (s, cwd) => ({ hook_event_name: "UserPromptSubmit", session_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "PreToolUse", session_id: s, cwd, tool_name: "Edit", tool_input: { file_path: file } }),
    post: (s, cwd) => ({ hook_event_name: "PostToolUse", session_id: s, cwd, tool_name: "Bash", tool_input: { command: "node --test test/example.test.js" }, exit_code: 0 }),
    stop: (s, cwd) => ({ hook_event_name: "Stop", session_id: s, cwd }),
    end: (s, cwd) => ({ hook_event_name: "SessionEnd", session_id: s, cwd }),
    promptOutput(out) {
      assert.match(out?.systemMessage || "", /Memro inbox:/);
      assert.match(out?.hookSpecificOutput?.additionalContext || "", /Messages the user sent you from the Memro app/);
    },
    claimsFile: true, tests: true,
  },
  {
    id: "codex", start: (s, cwd) => ({ hook_event_name: "SessionStart", session_id: s, cwd }),
    prompt: (s, cwd) => ({ hook_event_name: "UserPromptSubmit", session_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "PreToolUse", session_id: s, cwd, tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${path.relative(cwd, file).replaceAll("\\", "/")}\n*** End Patch` } }),
    post: (s, cwd) => ({ hook_event_name: "PostToolUse", session_id: s, cwd, tool_name: "Bash", tool_input: { command: "node --test test/example.test.js" }, exit_code: 0 }),
    stop: (s, cwd) => ({ hook_event_name: "Stop", session_id: s, cwd }),
    end: (s, cwd) => ({ hook_event_name: "SessionEnd", session_id: s, cwd }),
    promptOutput(out) {
      assert.match(out?.systemMessage || "", /Memro inbox:/);
      assert.match(out?.hookSpecificOutput?.additionalContext || "", /Messages the user sent you from the Memro app/);
    },
    claimsFile: true, tests: true,
  },
  {
    id: "gemini-cli", start: (s, cwd) => ({ hook_event_name: "SessionStart", session_id: s, cwd }),
    prompt: (s, cwd) => ({ hook_event_name: "BeforeAgent", session_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "BeforeTool", session_id: s, cwd, tool_name: "write_file", tool_input: { file_path: file } }),
    stop: (s, cwd) => ({ hook_event_name: "AfterAgent", session_id: s, cwd }),
    end: (s, cwd) => ({ hook_event_name: "SessionEnd", session_id: s, cwd }),
    promptOutput(out) {
      assert.equal(out?.hookSpecificOutput?.hookEventName, "BeforeAgent");
      assert.match(out?.hookSpecificOutput?.additionalContext || "", /Messages the user sent you from the Memro app/);
    },
    claimsFile: true,
  },
  {
    id: "cursor",
    prompt: (s, cwd) => ({ hook_event_name: "beforeSubmitPrompt", conversation_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "preToolUse", conversation_id: s, cwd, tool_name: "Write", tool_input: { file_path: file } }),
    stop: (s, cwd) => ({ hook_event_name: "stop", conversation_id: s, cwd, loop_count: 0 }),
    end: (s, cwd) => ({ hook_event_name: "sessionEnd", conversation_id: s, cwd }),
    promptOutput(out) { assert.equal(out, null); },
    claimsFile: true,
  },
  {
    id: "opencode", start: (s, cwd) => ({ hook_event_name: "SessionStart", session_id: s, cwd }),
    prompt: (s, cwd) => ({ hook_event_name: "UserPromptSubmit", session_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "PreToolUse", session_id: s, cwd, tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${path.relative(cwd, file).replaceAll("\\", "/")}\n*** End Patch` } }),
    stop: (s, cwd) => ({ hook_event_name: "Stop", session_id: s, cwd, stop_hook_active: true }),
    end: (s, cwd) => ({ hook_event_name: "SessionEnd", session_id: s, cwd }),
    promptOutput(out) {
      assert.match(out?.inbox || "", /Messages the user sent you from the Memro app/);
      assert.match(out?.hookSpecificOutput?.additionalContext || "", /Messages the user sent you from the Memro app/);
    },
    claimsFile: true,
  },
  {
    id: "antigravity", start: (s, cwd) => ({ hookEventName: "SessionStart", conversationId: s, cwd }),
    prompt: (s, cwd) => ({ hookEventName: "PreInvocation", conversationId: s, cwd, lastUserInput: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hookEventName: "PreToolUse", conversationId: s, cwd, toolCall: { name: "write_to_file", args: { TargetFile: file } } }),
    stop: (s, cwd) => ({ hookEventName: "Stop", conversationId: s, cwd, fullyIdle: true }),
    promptOutput(out) { assert.match(out?.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Messages the user sent you from the Memro app/); },
  },
  {
    id: "vscode", start: (s, cwd) => ({ hook_event_name: "SessionStart", session_id: s, cwd }),
    prompt: (s, cwd) => ({ hook_event_name: "UserPromptSubmit", session_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "PreToolUse", session_id: s, cwd, tool_name: "Edit", tool_input: { file_path: file } }),
    stop: (s, cwd) => ({ hook_event_name: "Stop", session_id: s, cwd }),
    end: (s, cwd) => ({ hook_event_name: "SessionEnd", session_id: s, cwd }),
    promptOutput(out) { assert.equal(out, null); },
  },
  {
    id: "windsurf",
    prompt: (s, cwd) => ({ agent_action_name: "pre_user_prompt", trajectory_id: s, cwd, tool_info: { user_prompt: "check the conformance fixture" } }),
    stop: (s, cwd) => ({ agent_action_name: "post_cascade_response", trajectory_id: s, cwd }),
    promptOutput(out) { assert.equal(out, null); },
  },
];

function invoke(hook, tool, event, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook, tool], { cwd: env.MEMRO_TEST_CWD, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (signal || code !== 0) return reject(new Error(`${tool} hook exited ${code} (${signal}): ${stderr}`));
      try { resolve(stdout.trim() ? JSON.parse(stdout) : null); }
      catch (error) { reject(new Error(`${tool} hook returned invalid JSON: ${error.message}; stderr: ${stderr}`)); }
    });
    child.stdin.end(JSON.stringify(event));
  });
}

test("installed hook conformance across all eight tool adapters", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro conformance "));
  const claims = new Map();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try { if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* report below */ }
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname, query: url.search, body });
    const json = (value) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (url.pathname === "/coordination/claim") {
      claims.set(body.resource, { ...body, session_id: body.session_id, reason: body.intent });
      return json({ granted: true, holder_session: body.session_id, holder_resource: body.resource });
    }
    if (url.pathname === "/coordination/active") {
      const session = req.headers["x-session-id"] || "unknown";
      return json({
        claims: [...claims.values()].filter((claim) => claim.session_id === session),
        intents: [{ id: `user-${session}`, resource: `inbox/${session}`, session_id: "user", from_person: true, intent: `conformance note for ${session}` }],
      });
    }
    if (url.pathname === "/coordination/release" || url.pathname === "/coordination/handoff") {
      claims.delete(body.resource);
      return json({ ok: true });
    }
    if (url.pathname === "/rules" || url.pathname === "/search") return json({ results: [] });
    if (url.pathname.startsWith("/coordination/")) return json({ ok: true, notified: true });
    return json({ results: [] });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const api = `http://127.0.0.1:${server.address().port}`;

  for (const adapter of tools) await t.test(adapter.id, async () => {
    const home = path.join(root, adapter.id);
    const cwd = path.join(home, "checkout");
    const hooks = path.join(home, ".memro", "hooks");
    const file = path.join(cwd, "src", "changed.js");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(home, "package.json"), '{"type":"module"}\n');
    fs.mkdirSync(path.dirname(hooks), { recursive: true });
    fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ api_url: api, api_key: "conformance-test-key" }));
    fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ enabled: false }));
    installHookFiles(hooks);
    const env = { ...process.env };
    for (const name of Object.keys(env)) if (name.toLowerCase() === "path") delete env[name];
    Object.assign(env, {
      MEMRO_HOME: home, MEMRO_API_URL: api, MEMRO_API_KEY: "conformance-test-key",
      MEMRO_HOOK_WAIT_SECONDS: "0", MEMRO_TEST_CWD: cwd, PATH: path.dirname(process.execPath),
    });
    const session = `conformance-${adapter.id}`;
    const hook = path.join(hooks, "memro-hook.mjs");
    const statusClaim = (state) => {
      const found = [...requests].reverse().find((request) => request.path === "/coordination/claim"
        && request.body.resource.startsWith(`agents/${adapter.id}:`));
      assert.ok(found, `${adapter.id} publishes an agent status lease`);
      const status = found.body.status;
      assert.equal(status.v, 1);
      for (const key of ["state", "state_since", "tool", "machine", "platform", "repo", "branch", "checkout", "workspace", "task", "now", "now_at", "results", "conflicts", "changed_files"]) {
        assert.ok(Object.hasOwn(status, key), `${adapter.id} status v1 has ${key}`);
      }
      assert.equal(status.state, state);
      assert.equal(status.tool, adapter.id);
      assert.equal(typeof status.machine, "string");
      assert.ok(["windows", "mac", "linux"].includes(status.platform));
      assert.equal(typeof status.results, "object");
      return found;
    };

    if (adapter.start) {
      await invoke(hook, adapter.id, adapter.start(session, cwd), env);
      statusClaim("idle");
    }
    const promptOutput = await invoke(hook, adapter.id, adapter.prompt(session, cwd), env);
    const promptLease = statusClaim("working");
    const promptStatus = promptLease.body.status;
    assert.equal(promptStatus.task, "check the conformance fixture");
    adapter.promptOutput(promptOutput);

    if (adapter.pre) {
      await invoke(hook, adapter.id, adapter.pre(session, cwd, file), env);
      const fileClaim = [...requests].reverse().find((request) => request.path === "/coordination/claim"
        && request.body.session_id === promptLease.body.session_id && request.body.resource.endsWith("/src/changed.js"));
      assert.equal(Boolean(fileClaim), Boolean(adapter.claimsFile), `${adapter.id} file claim behavior matches its adapter`);
      if (adapter.claimsFile) assert.equal(fileClaim.body.status, undefined, `${adapter.id} file claims stay distinct from status leases`);
    }
    if (adapter.post) {
      await invoke(hook, adapter.id, adapter.post(session, cwd), env);
      const afterTool = statusClaim("working").body.status;
      assert.equal(afterTool.results.tests.ok, true);
      assert.match(afterTool.results.tests.command, /^node --test/);
    }
    if (adapter.stop) {
      await invoke(hook, adapter.id, adapter.stop(session, cwd), env);
      statusClaim("idle");
    }
    if (adapter.end) {
      await invoke(hook, adapter.id, adapter.end(session, cwd), env);
      statusClaim("finished");
    }
  });
});
