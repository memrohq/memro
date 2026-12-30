// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawn } from "../src/child.js";
import { installHooks } from "../src/clients.js";
import { discoverHerdr } from "../src/workspace.js";
import { wakeInHerdr } from "../src/cli.js";
import { isolateGit } from "../test-support/git-env.js";
import "../test-support/workspace-env.js";

const tools = [
  {
    id: "claude-code", start: (s, cwd) => ({ hook_event_name: "SessionStart", session_id: s, cwd }),
    prompt: (s, cwd) => ({ hook_event_name: "UserPromptSubmit", session_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "PreToolUse", session_id: s, cwd, tool_name: "Edit", tool_input: { file_path: file } }),
    stop: (s, cwd) => ({ hook_event_name: "Stop", session_id: s, cwd }),
    end: (s, cwd) => ({ hook_event_name: "SessionEnd", session_id: s, cwd }),
    promptOutput(out) {
      assert.match(out?.systemMessage || "", /Memro inbox:/);
      assert.match(out?.hookSpecificOutput?.additionalContext || "", /Messages the user sent you from the Memro app/);
    },
  },
  {
    id: "codex", start: (s, cwd) => ({ hook_event_name: "SessionStart", session_id: s, cwd }),
    prompt: (s, cwd) => ({ hook_event_name: "UserPromptSubmit", session_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "PreToolUse", session_id: s, cwd, tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${path.relative(cwd, file).replaceAll("\\", "/")}\n*** End Patch` } }),
    stop: (s, cwd) => ({ hook_event_name: "Stop", session_id: s, cwd }),
    end: (s, cwd) => ({ hook_event_name: "SessionEnd", session_id: s, cwd }),
    promptOutput(out) {
      assert.match(out?.systemMessage || "", /Memro inbox:/);
      assert.match(out?.hookSpecificOutput?.additionalContext || "", /Messages the user sent you from the Memro app/);
    },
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
  },
  {
    id: "cursor",
    prompt: (s, cwd) => ({ hook_event_name: "beforeSubmitPrompt", conversation_id: s, cwd, prompt: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hook_event_name: "preToolUse", conversation_id: s, cwd, tool_name: "Write", tool_input: { file_path: file } }),
    stop: (s, cwd) => ({ hook_event_name: "stop", conversation_id: s, cwd, loop_count: 0 }),
    end: (s, cwd) => ({ hook_event_name: "sessionEnd", conversation_id: s, cwd }),
    promptOutput(out) { assert.equal(out, null); },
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
  },
  {
    id: "antigravity", start: (s, cwd) => ({ hookEventName: "SessionStart", conversationId: s, cwd }),
    prompt: (s, cwd) => ({ hookEventName: "PreInvocation", conversationId: s, cwd, lastUserInput: "check the conformance fixture" }),
    pre: (s, cwd, file) => ({ hookEventName: "PreToolUse", conversationId: s, cwd, toolCall: { name: "write_to_file", args: { TargetFile: file } } }),
    stop: (s, cwd) => ({ hookEventName: "Stop", conversationId: s, cwd, fullyIdle: true }),
    promptOutput(out) { assert.match(out?.injectSteps?.[0]?.systemMessage?.systemMessage || "", /Messages the user sent you from the Memro app/); },
  },
  {
    pre: (s, cwd, file) => ({ hook_event_name: "PreToolUse", session_id: s, cwd,
      tool_name: file.endsWith("held.js") ? "Edit" : "Write", tool_input: { file_path: file } }),
    id: "vscode", start: (s, cwd) => ({ hook_event_name: "SessionStart", session_id: s, cwd }),
    prompt: (s, cwd) => ({ hook_event_name: "UserPromptSubmit", session_id: s, cwd, prompt: "check the conformance fixture" }),
    stop: (s, cwd) => ({ hook_event_name: "Stop", session_id: s, cwd }),
    end: (s, cwd) => ({ hook_event_name: "SessionEnd", session_id: s, cwd }),
    promptOutput(out) { assert.match(out?.hookSpecificOutput?.additionalContext || "", /conformance note/); },
  },
  {
    id: "windsurf",
    prompt: (s, cwd) => ({ agent_action_name: "pre_user_prompt", trajectory_id: s, cwd, tool_info: { user_prompt: "check the conformance fixture" } }),
    stop: (s, cwd) => ({ agent_action_name: "post_cascade_response", trajectory_id: s, cwd }),
    promptOutput(out) { assert.equal(out, null); },
  },
];

const PR = "https://github.com/example/repo/pull/42";
const peer = "codex:peer0001";
const guard = "git branch -D topic";
const extendedApiTimeout = new URL("../test-support/extended-api-timeouts.mjs", import.meta.url).href;

// OpenCode spawns without an explicit env. Node can inherit the native
// environment directly, so replacing the process.env object misses children.
function pluginEnv(env) {
  const saved = new Map();
  for (const [key, value] of Object.entries(env)) {
    if (process.env[key] === value) continue;
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function shell(tool, session, cwd, command, output) {
  const post = output !== undefined;
  const raw = { session_id: session, cwd, tool_input: { command } };
  switch (tool) {
    case "cursor": return { cwd, conversation_id: session, hook_event_name: "beforeShellExecution", command };
    case "gemini-cli": return { ...raw, hook_event_name: post ? "AfterTool" : "BeforeTool", tool_name: "run_shell_command",
      tool_response: post ? { llmContent: output + "\nExit Code: 0", returnDisplay: output } : undefined };
    case "antigravity": return { cwd, conversationId: session, hookEventName: post ? "PostToolUse" : "PreToolUse",
      toolCall: { id: "call1", name: "run_command", args: { CommandLine: command } }, result: output, error: "" };
    default: return { ...raw, hook_event_name: post ? "PostToolUse" : "PreToolUse",
      tool_name: "Bash", tool_response: output, exit_code: post ? 0 : undefined };
  }
}

// Exercise the CLI's actual identity matching and prompt dispatch with a fake
// Herdr transport. An inbox message alone does not prove an idle pane woke.
async function wake(api, claim, session, cwd) {
  const tool = claim.status.tool;
  const agent = { "claude-code": "claude", "gemini-cli": "gemini", vscode: "copilot", cursor: "cursor-agent" }[tool] || tool;
  const row = { agent, agent_session: { value: session }, pane_id: "w1:p2", agent_status: "idle" };
  const prompts = [];
  const run = (_bin, args) => {
    if (args.includes("prompt")) prompts.push(args[4]);
    return JSON.stringify({ result: { agents: [row] } });
  };
  const to = claim.session_id;
  const { workspace } = discoverHerdr(to, cwd, { env: {}, run });
  claim.status.workspace = workspace;
  claim.reason = "idle [herdr default w1:p2@" + os.hostname() + "]";
  const sent = await wakeInHerdr(api, "fixture", to, run, () => true);
  return sent && prompts.length === 1 && prompts[0] === row.pane_id;
}

function invoke(hook, tool, event, env, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook, tool], { cwd: env.MEMRO_TEST_CWD, env, signal, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal || code !== 0) return reject(new Error(`${tool} hook exited ${code} (${signal})`));
      try { resolve(stdout.trim() ? JSON.parse(stdout) : null); }
      catch { reject(new Error(`${tool} hook returned invalid JSON`)); }
    });
    child.stdin.end(JSON.stringify(event));
  });
}

const results = {};
const outputDir = process.env.MEMRO_CONFORMANCE_DIR;
for (const adapter of tools) test("installed hook conformance for " + adapter.id, { timeout: 180_000 }, async (t) => {
  const original = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro conformance "));
  const requests = [];
  const claims = new Map();
  isolateGit(root);
  const gitPath = process.env.PATH;
  for (const name of Object.keys(process.env)) {
    if (/^(MEMRO_|CODEX_HOME|COPILOT_HOME|OPENCODE_CONFIG_DIR|XDG_CONFIG_HOME|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE)/i.test(name)) delete process.env[name];
  }
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try { if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* report below */ }
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname, query: url.search, body });
    const json = (value) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (url.pathname === "/coordination/claim") {
      if (body.resource.endsWith("/src/held.js")) return json({ granted: false, holder_session: peer, holder_resource: body.resource });
      claims.set(body.resource, { ...body, session_id: body.session_id, reason: body.intent });
      return json({ granted: true, holder_session: body.session_id, holder_resource: body.resource });
    }
    if (url.pathname === "/coordination/active") {
      const session = req.headers["x-session-id"] || "unknown";
      return json({
        claims: [...claims.values()].filter((claim) => !req.headers["x-session-id"] || claim.session_id === session)
          .concat({ resource: "branches/topic", session_id: peer }),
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

  {
    const home = path.join(root, adapter.id);
    const cwd = path.join(home, "checkout");
    const hooks = path.join(home, ".memro", "hooks");
    const file = path.join(cwd, "src", "changed.js");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(home, "package.json"), '{"type":"module"}\n');
    fs.mkdirSync(path.dirname(hooks), { recursive: true });
    fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ api_url: api, api_key: "conformance-test-key" }));
    fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ enabled: false }));
    process.env.MEMRO_HOME = home;
    const settings = installHooks({ tool: adapter.id, scope: "project", cwd });
    assert.ok(settings.startsWith(home + path.sep));
    const config = adapter.id === "opencode" ? null : JSON.parse(fs.readFileSync(settings, "utf8"));
    const events = config?.hooks || config?.["memro-coordination"];
    const env = { ...process.env };
    for (const name of Object.keys(env)) if (name.toLowerCase() === "path") delete env[name];
    Object.assign(env, {
      MEMRO_HOME: home, MEMRO_API_URL: api, MEMRO_API_KEY: "conformance-test-key",
      MEMRO_DISABLE_CONFLICT_SCAN: "1", MEMRO_HOOK_WAIT_SECONDS: "0", MEMRO_TEST_CWD: cwd, PATH: hooks,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${extendedApiTimeout}`].filter(Boolean).join(" "),
    });
    const session = adapter.id === "opencode" ? "ses_1234567890abcdefgh" : "01a24732-f3cc-7442-9e6d-699c4e44c5c0";
    const hook = path.join(hooks, "memro-hook.mjs");
    let plugin;
    let toast;
    if (adapter.id === "opencode") {
      const { MemroPlugin } = await import(pathToFileURL(settings));
      plugin = await MemroPlugin({ directory: cwd, client: { tui: { showToast({ body }) { toast = body.message; } } } });
    } else assert.ok(events);
    const send = async (event, options = {}) => {
      const childEnv = options.git ? { ...env, PATH: gitPath } : env;
      if (plugin && event.hook_event_name === "PreToolUse") {
        const restore = pluginEnv(childEnv);
        const patch = event.tool_name === "apply_patch";
        const args = patch ? { patchText: event.tool_input.command } : event.tool_input;
        try {
          toast = null;
          await plugin["tool.execute.before"]({ tool: patch ? "apply_patch" : "bash", sessionID: session }, { args });
          return toast;
        } catch (error) { return { deny: error.message }; }
        finally { restore(); }
      }
      if (events) {
        const name = event.hook_event_name || event.hookEventName || event.agent_action_name;
        const group = events[name]?.[0];
        assert.ok(group && JSON.stringify(group).includes("memro-hook.mjs"), "registered " + name);
        if (group.matcher) assert.match(event.tool_name, new RegExp(group.matcher));
        if (adapter.id === "windsurf") assert.match(group[process.platform === "win32" ? "powershell" : "bash"], /memro-hook\.mjs" windsurf$/);
      }
      return invoke(hook, adapter.id, event, childEnv, t.signal);
    };
    const sendUntil = async (event, condition) => {
      // Under the eight-worker suite, a hook process can return after its
      // bounded API attempt times out. Retry the idempotent fixture event
      // until its expected observable response arrives.
      while (true) {
        t.signal.throwIfAborted();
        const value = await send(event);
        if (condition(value)) return value;
      }
    };
    const statusClaim = (state, findMatchingState = false) => {
      const found = [...requests].reverse().find((request) => request.path === "/coordination/claim"
        && request.body.resource.startsWith(`agents/${adapter.id}:`)
        && (!findMatchingState || request.body.status?.state === state));
      assert.ok(found, `${adapter.id} publishes an agent status lease`);
      const status = found.body.status;
      assert.equal(status.v, 1);
      assert.ok(Number.isSafeInteger(status.event_at_ms), "status carries the event time");
      for (const key of ["state", "state_since", "tool", "machine", "platform", "repo", "branch", "checkout", "workspace", "task", "now", "now_at", "results", "conflicts", "changed_files"]) {
        assert.ok(Object.hasOwn(status, key), `${adapter.id} status v1 has ${key}`);
      }
      assert.equal(status.state, state);
      assert.equal(status.tool, adapter.id);
      assert.equal(typeof status.machine, "string");
      assert.equal(status.platform, { win32: "windows", darwin: "mac", linux: "linux" }[process.platform]);
      assert.equal(typeof status.results, "object");
      return found;
    };

    if (adapter.start) {
      await send(adapter.start(session, cwd));
      statusClaim("idle");
    }
    const promptOutput = await send(adapter.prompt(session, cwd));
    const promptLease = statusClaim("working");
    const promptStatus = promptLease.body.status;
    assert.equal(promptStatus.task, "check the conformance fixture");
    adapter.promptOutput(promptOutput);

    const id = adapter.id;
    const to = promptLease.body.session_id;
    const result = { status: promptStatus.v === 1 && promptStatus.state === "working",
      file_claims: false, conflict_warnings: false, git_guard_warnings: false, pr_events: false };
    if (!adapter.pre) {
      assert.doesNotMatch(Object.keys(events).join(" "), /tooluse|run_command|write_code/i);
    } else {
      await send(adapter.pre(session, cwd, file));
      const fileClaim = requests.find(({ path, body }) => path === "/coordination/claim"
        && body.session_id === to && body.resource.endsWith("/src/changed.js"));
      result.file_claims = !!fileClaim && fileClaim.body.status === undefined;
      const heldEdit = adapter.pre(session, cwd, path.join(cwd, "src", "held.js"));
      const refusalOf = (value) => value?.hookSpecificOutput?.permissionDecisionReason || value?.deny || value?.reason || value?.agent_message;
      const conflict = await sendUntil(heldEdit, (value) => !!refusalOf(value));
      const refusal = refusalOf(conflict);
      result.conflict_warnings = !!refusal?.includes(peer) && refusal.includes("held.js");
      assert.ok(result.file_claims, "file claim distinct from agent status");
      assert.equal(result.conflict_warnings, result.file_claims, "held edit names the other session and file");

      const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore", timeout: 5000 });
      git("init", "-q", "-b", "main");
      git("commit", "--allow-empty", "-qm", "fixture");
      const warning = await send(shell(id, session, cwd, guard), { git: true });
      const notice = id === "antigravity" ? await send(adapter.prompt(session, cwd)) : warning;
      result.git_guard_warnings = new RegExp(peer + ".*branch --merged").test(JSON.stringify(notice));
      assert.ok(result.git_guard_warnings, "Git warning includes owner and safe alternative");

      const create = "gh pr create";
      await send(shell(id, session, cwd, create));
      const announcements = () => requests.filter(r => r.path === "/coordination/intent" && r.body.resource?.startsWith("inbox/memro-pr/"));
      assert.equal(announcements().length, 0, "a command alone cannot announce a PR");
      const testCommand = "node --test test/example.test.js";
      const hasPost = plugin ? !!plugin["tool.execute.after"] : !!(events.PostToolUse || events.AfterTool);
      if (id !== "cursor") assert.ok(hasPost, "shell completion registered");
      if (!hasPost) {
        // A pre-only adapter can still verify a mutation on its next event.
        // Supply the second gh view snapshot only in this temporary installation.
        fs.renameSync(path.join(hooks, "child.js"), path.join(hooks, "real-child.js"));
        fs.writeFileSync(path.join(hooks, "child.js"), `
          export * from "./real-child.js";
          import { execFileSync as run } from "./real-child.js";
          export const execFileSync = (bin, args, opts) => bin === "gh" && args[1] === "view"
            ? JSON.stringify({ url: "${PR}", state: "OPEN", headRefOid: "abc" }) : run(bin, args, opts);`);
        await send(shell(id, session, cwd, testCommand));
      } else if (plugin) {
        // Exercise the installed V1 and V2 entrypoints with their native shapes.
        const v2 = await import(pathToFileURL(path.join(path.dirname(settings), "memro-coordination", "index.js")));
        const handlers = {};
        const dispose = await v2.default.setup({ location: { directory: cwd }, session: { hook() {} },
          tool: { hook(name, callback) { handlers[name] = callback; } }, event: { subscribe: async function* () {} } });
        // Prove both plugin generations actually inherit the fixture environment.
        const log = path.join(home, "plugin-env.log");
        const restore = pluginEnv({ ...env, MEMRO_TEST_PLUGIN_LOG: log });
        try {
          await plugin["tool.execute.after"]({ tool: "bash", sessionID: session, args: { command: create } }, { output: PR, metadata: { exit: 0 } });
          await handlers["execute.after"]({ tool: "bash", sessionID: session, input: { command: testCommand },
            status: "completed", result: { content: [], metadata: { exit: 0 } } });
        } finally { restore(); dispose(); }
        const inherited = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
        assert.deepEqual(inherited, [[hooks, "1"], [hooks, "1"]], "V1 and V2 inherit isolated hook settings");
      } else {
        await send(shell(id, session, cwd, create, PR));
        await send(shell(id, session, cwd, testCommand, "passed"));
      }
      // Each invocation resolves on child close, after flushReports. No
      // further request can arrive from the finished process.
      const completedStatus = [...requests].reverse().find((request) => request.path === "/coordination/claim"
        && request.body.resource.startsWith(`agents/${adapter.id}:`) && request.body.status?.results?.prs?.includes(PR)
        && request.body.status?.results?.tests?.command === testCommand)?.body.status;
      assert.ok(completedStatus, JSON.stringify(requests.filter(r => r.body?.status).map(r => r.body.status.results)));
      const after = completedStatus.results;
      assert.match(after.tests.command, /^node --test/);
      assert.equal(after.tests?.ok ?? null, hasPost ? true : null);
      const boardPRs = completedStatus.results.prs || [];
      result.pr_events = announcements().length === 1 && announcements()[0].body.intent === "opened " + PR && boardPRs.includes(PR);
      assert.deepEqual(announcements().map(r => r.body.intent), ["opened " + PR], "verified broadcast plus a board link");
      if (id === "gemini-cli") {
        const event = shell(id, session, cwd, "npm test", "");
        event.tool_response = { llmContent: "No exit information", returnDisplay: "Completed" };
        await send(event);
        const unknown = statusClaim("working").body.status.results.tests;
        assert.equal(unknown.command, "npm test");
        assert.equal(unknown.ok, null);
        event.tool_response.error = "Tool failed";
        await send(event);
        assert.equal(statusClaim("working").body.status.results.tests.ok, false);
      }
    }

    await send(adapter.stop(session, cwd));
    const idle = statusClaim("idle");
    // Deliver an earlier callback after idle. Exercise the installed OpenCode
    // plugin clock before spawn, and the native event mappings for other tools.
    if (plugin) {
      const restore = pluginEnv(env);
      const clock = t.mock.method(Date, "now", () => promptStatus.event_at_ms);
      try {
        await plugin["tool.execute.after"]({ tool: "bash", sessionID: session, args: { command: "npm test" } },
          { output: "passed", metadata: { exit: 0 } });
      } finally { restore(); clock.mock.restore(); }
    } else {
      const late = !adapter.pre ? adapter.prompt(session, cwd)
        : shell(id, session, cwd, "npm test", id === "cursor" ? undefined : "passed");
      await send({ ...late, memro_event_at_ms: promptStatus.event_at_ms });
    }
    assert.equal(statusClaim("idle"), idle, "late event cannot replace the idle claim");
    result.wake = await wake(api, claims.get("agents/" + to), session, cwd);
    assert.ok(result.wake, "wake targets the verified idle session");
    if (adapter.end) {
      await send(adapter.end(session, cwd));
      statusClaim("finished", true);
    }
    // A new command channel requires an explicit application/acknowledgment
    // probe. Never infer remote control from a prompt, a lease or a wake.
    const commands = requests.filter(r => r.path.startsWith("/coordination/commands"));
    assert.equal(commands.length, 0, "add a remote-command fixture when the hook starts handling commands");
    result.remote_control = commands.some(r => r.body?.state === "applied");
    results[id] = result;
  }
});

after(() => {
  if (outputDir && Object.keys(results).length === tools.length) {
    const os = { win32: "windows", linux: "linux", darwin: "macos" }[process.platform];
    assert.ok(os);
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, os + ".json"), JSON.stringify({ os, results }, null, 2) + "\n");
  }
});
