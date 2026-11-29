// `memro run <claude|codex> "<task>"`: start an agent on a task in its own git
// worktree, and route its permission prompts to the user's phone or desktop
// (ADR 0039). Memro starts the agent CLI the user already has, in its headless
// control mode; it has no agent loop of its own. The installed hooks still
// run inside the agent, so file claims, status, messages and handoff notes work
// as in any other window.
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { call, checkoutOf, loadConfig, readTask, repoOf, tagged, taskOf, unread, writeTask } from "./hook.js";

const POLL_MS = 2000;
const YES = /^(y|yes|ok|okay|allow|approve|approved|go|go ahead|sure|yep)\b[.!]?$/i;
const NO = /^(n|no|deny|denied|stop|nope|don'?t)\b[.!]?$/i;
// Memro's own tools: the user already chose to connect them.
const OWN_MCP = /^mcp__memro__/;

/** A reply to a permission prompt: yes allows, no denies, anything else denies
 * and goes to the agent as the user's instruction. */
export function parseAnswer(text = "") {
  const t = String(text).trim();
  if (YES.test(t)) return { allow: true };
  if (NO.test(t)) return { allow: false, message: "The user denied this." };
  return { allow: false, message: `The user denied this and said: ${t}` };
}

/** A worktree name from a task: its first words, kebab-case, plus a short id. */
export const slugOf = (task) =>
  `${taskOf(task).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32).replace(/-$/, "") || "task"}-${crypto.randomBytes(2).toString("hex")}`;

/** A one-line description of what the agent asks to do, for the status and the phone. */
export function describe(tool, input = {}) {
  const what = input.command || input.file_path || input.path || input.url || input.pattern || "";
  const s = `${tool}${what ? ` ${String(what).replace(/\s+/g, " ")}` : ""}`;
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
}

/** A new worktree for the task off the current branch, outside the repo so it
 * never shows up in its git status. */
function worktree(cwd, slug) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
  const dir = path.join(os.homedir(), ".memro", "worktrees", `${path.basename(root)}-${slug}`);
  execFileSync("git", ["worktree", "add", "-q", "-b", `memro/${slug}`, dir], { cwd: root, stdio: "inherit" });
  return dir;
}

/** Wait for the user's answer from Memro messages (phone, desktop, `memro send`)
 * or this terminal, whichever comes first. */
function waitForAnswer(cfg, session, question, { signal }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (text, from) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      rl?.close();
      console.log(`  ${from === "terminal" ? "" : `answered from ${from}: `}${text}`);
      resolve(parseAnswer(text));
    };
    const timer = setInterval(async () => {
      if (signal.aborted) return finish("no", "terminal");
      const active = await call(cfg, "/coordination/active", undefined, session).catch(() => null);
      const [m] = active ? unread(active.intents || [], session) : [];
      if (m) finish(m.intent, m.session_id);
    }, POLL_MS);
    const rl = process.stdin.isTTY ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
    rl?.question(`  ${question}\n  Allow? [y/n, or type an instruction] `, (t) => finish(t || "no", "terminal"));
  });
}

/** Set this run's status on the board; "waiting for you" also pushes to the phone. */
const setStatus = (cfg, session, cwd, state, text) =>
  call(cfg, "/coordination/claim", {
    resource: `agents/${session}`,
    session_id: session,
    intent: tagged(`${state} · ${repoOf(cwd)} — ${text}`, checkoutOf(cwd)),
    ttl_seconds: 7200,
  }).catch(() => {});

/** Claude Code through `-p` with stream-json: permission prompts arrive as
 * `can_use_tool` control requests and are answered on stdin. */
function claude({ cwd, task, extra, here }, ask, out) {
  const id = crypto.randomUUID();
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--permission-prompt-tool", "stdio", "--session-id", id,
    // Its own worktree is the agent's to change; anything else still asks.
    "--permission-mode", here ? "default" : "acceptEdits", ...extra];
  const p = spawn("claude", args, { cwd, stdio: ["pipe", "pipe", "inherit"] });
  const send = (o) => p.stdin.write(`${JSON.stringify(o)}\n`);
  const session = `claude-code:${id.slice(0, 8)}`;
  const done = new Promise((resolve, reject) => {
    p.on("error", reject);
    p.on("exit", (code) => resolve(code));
    lines(p.stdout, async (m) => {
      if (m.type === "control_request" && m.request?.subtype === "can_use_tool") {
        const r = m.request;
        const a = OWN_MCP.test(r.tool_name) ? { allow: true } : await ask(describe(r.tool_name, r.input));
        send({ type: "control_response", response: { subtype: "success", request_id: m.request_id,
          response: a.allow ? { behavior: "allow", updatedInput: r.input } : { behavior: "deny", message: a.message } } });
      } else if (m.type === "assistant") {
        for (const c of m.message?.content || []) {
          if (c.type === "text" && c.text.trim()) out(c.text.trim());
          if (c.type === "tool_use") out(`› ${describe(c.name, c.input)}`, true);
        }
      } else if (m.type === "result") {
        p.stdin.end();
      }
    });
  });
  send({ type: "user", message: { role: "user", content: task } });
  return { session, done, stop: () => p.kill("SIGINT") };
}

/** Codex through `codex app-server` (JSON-RPC): approvals arrive as requests from the server. */
function codex({ cwd, task, extra, here }, ask, out) {
  // Its -c options (e.g. -c sandbox_workspace_write.network_access=true) go to the app server.
  const p = spawn("codex", ["app-server", ...extra], { cwd, stdio: ["pipe", "pipe", "inherit"] });
  let next = 0;
  const pending = new Map();
  const send = (o) => p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);
  const rpc = (method, params) => new Promise((resolve, reject) => {
    pending.set(++next, { resolve, reject });
    send({ id: next, method, params });
  });
  let finished;
  const done = new Promise((resolve, reject) => {
    finished = resolve;
    p.on("error", reject);
    p.on("exit", (code) => resolve(code));
  });
  lines(p.stdout, async (m) => {
    if (m.id != null && !m.method && pending.has(m.id)) {
      const h = pending.get(m.id);
      pending.delete(m.id);
      return m.error ? h.reject(new Error(m.error.message)) : h.resolve(m.result);
    }
    if (m.id != null && m.method) {
      const q = m.params || {};
      if (m.method === "item/commandExecution/requestApproval" || m.method === "item/fileChange/requestApproval") {
        const what = m.method.includes("command") ? describe("Bash", { command: q.command || q.reason }) : describe("Edit", { path: q.reason || "files" });
        const a = await ask(what);
        return send({ id: m.id, result: { decision: a.allow ? "accept" : "decline" } });
      }
      if (m.method === "mcpServer/elicitation/request") {
        const a = q.serverName === "memro" ? { allow: true } : await ask(describe(`MCP ${q.serverName || ""}`, { command: q._meta?.tool_name || q.message }));
        return send({ id: m.id, result: { action: a.allow ? "accept" : "decline", content: a.allow ? {} : null } });
      }
      // shortcut: other requests (extra sandbox permissions, questions for the
      // user) are refused; answer them once the phone has a UI for them.
      return send({ id: m.id, error: { code: -32601, message: "memro run doesn't answer this request" } });
    }
    if (m.method === "item/completed") {
      const it = m.params?.item || {};
      if (it.type === "agentMessage" && it.text) out(it.text.trim());
      if (it.type === "commandExecution") out(`› ${describe("Bash", { command: it.command })}`, true);
    }
    if (m.method === "turn/completed") {
      p.stdin.end();
      p.kill();
      finished(0);
    }
  });
  const started = (async () => {
    await rpc("initialize", { clientInfo: { name: "memro-run", version: "1" } });
    send({ method: "initialized" });
    const t = await rpc("thread/start", { cwd, approvalPolicy: "on-request", sandbox: here ? "read-only" : "workspace-write" });
    const threadId = t.thread?.id || t.threadId;
    await rpc("turn/start", { threadId, input: [{ type: "text", text: task }] });
    return `codex:${threadId.slice(0, 8)}`;
  })();
  return { session: started, done, stop: () => p.kill("SIGINT") };
}

/** Each JSON line a child prints, parsed. */
function lines(stream, onMessage) {
  let buf = "";
  stream.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      Promise.resolve(onMessage(m)).catch((err) => console.error(`memro run: ${err.message}`));
    }
  });
}

const DRIVERS = { claude, "claude-code": claude, codex };

export async function run(opts, { dim = (s) => s } = {}) {
  const [agent, ...rest] = opts.args;
  const extra = opts.passthrough || [];
  const task = rest.join(" ").trim();
  if (!DRIVERS[agent] || !task) throw new Error('Usage: npx memro-cli run <claude|codex> "<task>" [--here] [-- <agent flags>]');
  const cfg = loadConfig();
  if (!cfg) throw new Error("Not connected: run `npx memro-cli connect` first, so approvals can reach your phone.");

  const slug = slugOf(task);
  const cwd = opts.here ? process.cwd() : worktree(process.cwd(), slug);
  if (!opts.here) console.log(dim(`Worktree: ${cwd}`));

  const abort = new AbortController();
  let session = "";
  // One prompt at a time: parallel tool calls ask together, and one answer must not answer two.
  let queue = Promise.resolve();
  const ask = (what) => (queue = queue.then(async () => {
    // The hook's own "waiting for you" status (Notification) names the session's
    // task, so the open prompt stands in as the task until it's answered.
    const was = readTask(session);
    writeTask(session, `Approve: ${what}`);
    await setStatus(cfg, session, cwd, "waiting for you", `Approve: ${what}`);
    const a = await waitForAnswer(cfg, session, what, { signal: abort.signal });
    writeTask(session, was || taskOf(task));
    await setStatus(cfg, session, cwd, "working", was || taskOf(task));
    return a;
  }));
  const out = (text, quiet) => console.log(quiet ? dim(text) : text);
  const agentRun = DRIVERS[agent]({ cwd, task, extra, here: opts.here }, ask, out);
  session = await agentRun.session;
  console.log(dim(`Session ${session}: answer its prompts here, from the Memro app, or with \`npx memro-cli send ${session} yes\``));
  process.once("SIGINT", () => { abort.abort(); agentRun.stop(); });

  const code = await agentRun.done;
  await call(cfg, "/coordination/release", { resource: `agents/${session}`, session_id: session, status: "completed" }).catch(() => {});
  if (!opts.here) console.log(dim(`\nDone. The work is on branch memro/${slug} in ${cwd}; from there, \`npx memro-cli land\` lands it.`));
  if (code) process.exitCode = code;
}
