// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Runs the account's remote commands for this machine's agents (ADR 0050, 0051).
// It fails closed: a command that can't be verified never reaches an agent.
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { memroHome } from "./home.js";
import { execFileSync } from "./child.js";
import { idleTurn } from "./status.js";
import { herdrAgent, listHerdr, onPath, orcaCli, runOrca, sameHerdrProcess, t3Installed } from "./workspace.js";

export const REMOTE_RUNNER_ROUTES = Object.freeze({
  poll: (machineId) => `/coordination/commands?machine_id=${encodeURIComponent(machineId)}`,
  receipt: "/coordination/commands/receipt",
  inbox: "/coordination/intent",
});

// The server accepts at most 15 minutes. Finished IDs are kept far longer, so
// a wrong clock can't make a redelivered command look new.
const KEEP_FINISHED_MS = 24 * 3600_000;
const UNCERTAIN = "outcome unknown: the runner stopped or lost contact while acting; the command was not retried";

// The server signs this exact form: sorted keys, no escaping of < > & or U+2028.
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => item === undefined ? "null" : canonicalJson(item)).join(",")}]`;
  return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

const validString = (value) => typeof value === "string" && value.length > 0;
const machineName = (value) => validString(value) ? value.trim().toLowerCase() : "";
const defaultJournalPath = () => path.join(memroHome(), ".memro", "remote-command-journal.json");
const rejected = (reason) => ({ status: "rejected", reason });
const failed = (reason) => ({ status: "failed", reason });

async function readJournal(file) {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    if (!data?.commands || typeof data.commands !== "object" || Array.isArray(data.commands)) throw new Error("unexpected contents");
    // No prototype: an ID such as __proto__ must be journaled like any other.
    return { commands: Object.assign(Object.create(null), data.commands) };
  } catch (error) {
    if (error.code === "ENOENT") return { commands: Object.create(null) };
    // Without the journal a command could run twice, so don't start over.
    throw new Error(`remote command journal unavailable: ${error.message}`);
  }
}

async function writeJournal(file, journal) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(journal)}\n`, { encoding: "utf8", mode: 0o600 });
  try { await fs.rename(temp, file); }
  catch (error) { await fs.rm(temp, { force: true }).catch(() => {}); throw error; }
}

/** The runner's own API key is the HMAC secret. */
export function verifyCommandSignature(command, key) {
  if (!command || !validString(key) || !validString(command.signature)) return false;
  const { signature, ...signed } = command;
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", key).update(canonicalJson(signed)).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

const live = (command, at) => Number.isSafeInteger(command.expires_at) && command.expires_at > at;

// An adapter must not read the text as an option or as keystrokes. Anything
// else still reaches the agent, through its inbox.
const plainText = (text, controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/) => !text.startsWith("-") && !controls.test(text);

// Whether a failed launch certainly sent nothing: the program never started,
// or herdr refused the target before typing.
function notIssued(error) {
  if (["ENOENT", "EACCES", "EINVAL"].includes(error.code)) return true;
  return /"code"\s*:\s*"(?:agent_blocked|agent_not_found|server_not_running)"/.test(String(error.stderr || ""));
}

// Each adapter returns null when it can't verify the target. Only then does
// the prompt go to the inbox: after a submission, a second route could
// deliver it twice.
const ADAPTERS = {
  herdr(target, text, { run, has }) {
    if (!has("herdr") || !plainText(text)) return null;
    const where = ["--session", target.session_name || "default"];
    let agents;
    try { agents = listHerdr(run, where, 15_000); } catch { return null; }
    const { id } = target.workspace;
    let agent = herdrAgent(agents, target.session_id);
    if (!agent) try { agent = sameHerdrProcess(agents, target.session_id, target.workspace, run, where); } catch { return null; }
    if (agent ? agent.pane_id !== id : agents.some((row) => row.pane_id === id && row.agent_session)) {
      return rejected("herdr target identity changed");
    }
    if (!agent || !idleTurn(agent.agent_status)) return null;
    return submit("herdr", () => run("herdr", [...where, "agent", "prompt", id, text],
      { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", windowsHide: true, timeout: 15_000 }));
  },
  t3(target, text, { run, has }) {
    const bin = has("t3") ? "t3" : t3Installed();
    if (!bin || target.state !== "idle" || !plainText(text)) return null;
    return submit("T3 Code", () => run(bin, ["thread", "send", target.workspace.id, text], { stdio: "ignore", timeout: 30_000 }));
  },
  orca(target, text, { run, has }) {
    const bin = orcaCli(has);
    // orca.cmd runs through cmd.exe, which would interpret remote text. Orca
    // types the text, so a line break would also submit it early.
    if (!bin || /\.(?:cmd|bat)$/i.test(bin) || target.state !== "idle" || !plainText(text, /[\x00-\x1f\x7f-\x9f]/)) return null;
    return submit("Orca", () => runOrca(run, bin, target.workspace,
      ["terminal", "send", "--terminal", target.workspace.id, "--text", text, "--enter"], { stdio: "ignore", timeout: 30_000 }));
  },
};

function submit(name, send) {
  try {
    send();
    return { status: "applied", reason: `${name} accepted the prompt` };
  } catch (error) {
    // Don't pass on error.message: it repeats the command line, prompt included.
    return notIssued(error) ? null : failed(`${name} did not confirm the prompt; ${UNCERTAIN}`);
  }
}

// Works in any terminal: the agent's hook shows the message when it next acts.
async function leaveInInbox(command, target, { api, key, fetchImpl, clock = Date.now }) {
  const ttl = Math.floor((command.expires_at - clock()) / 1000);
  if (ttl < 1) return rejected("command expired before delivery");
  const own = command.sender_id === target.owner_id;
  try {
    await request(api, key, REMOTE_RUNNER_ROUTES.inbox, { method: "POST", fetchImpl, body: {
      resource: `inbox/${command.session_id}`, session_id: own ? "user" : "teammate", ttl_seconds: ttl,
      intent: own ? command.text : `From a teammate allowed to prompt this run: ${command.text}`,
    } });
  } catch (error) {
    return error.status >= 400 && error.status < 500 ? rejected(`inbox refused the prompt (${error.status})`)
      : failed(`the inbox did not confirm the prompt; ${UNCERTAIN}`);
  }
  // Stored is not the same as accepted by the agent, and the server already
  // shows the command as delivered. So this outcome sends no receipt.
  return { status: "delivered", reason: "waiting in the agent's inbox" };
}

/** Act on a command whose signature and expiry were already checked. */
export async function executeRemoteCommand(command, { machineId, runs, run = execFileSync, has = onPath, ...account }) {
  const machine = machineName(machineId);
  if (!command || !machine || !Array.isArray(runs)) return rejected("runner identity unavailable");
  if (machineName(command.machine_id) !== machine) return rejected("command targets another machine");
  if (!["run_id", "agent_id", "session_id", "generation", "sender_id"].every((field) => validString(command[field]))) return rejected("incomplete target identity");
  const target = runs.find((item) => ["run_id", "agent_id", "session_id", "generation"].every((field) => item[field] === command[field]));
  if (!target || machineName(target.machine_id) !== machine || (target.attempt_id || "") !== (command.attempt_id || "")) return rejected("run is not active on this machine");
  if (!validString(target.owner_id)) return rejected("run owner is unknown");
  // People control their own runs. Team control only opens a run to others.
  const own = command.sender_id === target.owner_id;
  if (!own && target.team_control !== true) return rejected("run is not opted in to team control");
  if (command.action === "approve" || command.action === "deny") {
    if (!validString(command.request_id) || !validString(command.action_digest)) return rejected("incomplete approval identity");
    if (!own && !(Array.isArray(target.delegates) && target.delegates.includes(command.sender_id))) return rejected("approval delegation unavailable");
    // One pending request, by ID and exact action. A changed request needs a new answer.
    if (target.request_id !== command.request_id || target.action_digest !== command.action_digest) return rejected("that permission prompt is no longer waiting");
    return answerApproval(command);
  }
  if (command.action === "stop") return rejected("stop adapter unavailable");
  if (command.action !== "prompt" || !validString(command.text)) return rejected("unsupported or incomplete action");
  return deliverToWindow(target, command.text, { run, has }) || leaveInInbox(command, target, account);
}

/** Submit a prompt in the agent's own window, or null when that window can't
 * be verified. An outcome that isn't null or rejected may have reached it. */
export function deliverToWindow(target, text, { run = execFileSync, has = onPath } = {}) {
  const { workspace } = target;
  const adapter = workspace?.verified === true && validString(workspace.id) && Object.hasOwn(ADAPTERS, workspace.kind) && ADAPTERS[workspace.kind];
  return adapter ? adapter(target, text, { run, has }) : null;
}

const REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const approvalFile = (id) => path.join(memroHome(), ".memro", "approvals", `${id}.json`);
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A permission prompt as the board shows it, or null when it must be answered
 * at the machine because the board couldn't show it properly. */
export function pendingApproval({ tool_name: tool, tool_input: input }, redact = (text) => text) {
  // These ask the person something; allow or deny isn't an answer to them.
  if (!validString(tool) || ["AskUserQuestion", "ExitPlanMode"].includes(tool)) return null;
  const args = input && typeof input === "object" ? input : {};
  const only = (...names) => Object.keys(args).every((name) => names.includes(name));
  // A file edit shows its file, like the board does. Unusual options, such as
  // turning off the sandbox, show the whole input.
  const text = validString(args.command) && only("command", "description", "timeout", "run_in_background") ? args.command
    : validString(args.file_path) && ["Edit", "MultiEdit", "Read", "Write"].includes(tool) ? args.file_path : canonicalJson(args);
  // Invisible or text-reversing characters could make it look like something else.
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(text)) return null;
  const summary = redact(text).trim();
  if (!summary || summary.length > 1000) return null;
  return { request_id: randomUUID(), action_digest: createHash("sha256").update(canonicalJson({ tool, input: args })).digest("hex"),
    approval: { tool: tool.slice(0, 120), summary } };
}

// Hand the signed command to the hook waiting at the prompt. Taking the file
// is how the hook accepts it, so exactly one side ends up with it.
async function answerApproval(command, waitMs = 5000) {
  if (!REQUEST_ID.test(command.request_id)) return rejected("unknown permission prompt");
  const file = approvalFile(command.request_id);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(`${file}.tmp`, JSON.stringify(command), { mode: 0o600 });
    await fs.rename(`${file}.tmp`, file);
  } catch { return rejected("could not reach the permission prompt"); }
  const taken = { status: "applied", reason: `${command.action} given to the permission prompt; an answer already given at the machine wins` };
  for (const end = Date.now() + waitMs; Date.now() < end; await pause(100)) if (!existsSync(file)) return taken;
  try { await fs.unlink(file); } catch (error) { if (error.code === "ENOENT") return taken; }
  return rejected("that permission prompt is no longer waiting");
}

/** Wait at a permission prompt for a signed answer: "approve", "deny" or null.
 * `current` says whether this is still the prompt the board shows. */
export async function waitForApproval(pending, { key, session, current, waitMs, everyMs = 300 }) {
  const file = approvalFile(pending.request_id);
  for (const end = Date.now() + waitMs; Date.now() < end && current(); await pause(everyMs)) {
    const mine = `${file}.taken`;
    try { await fs.rename(file, mine); } catch { continue; }
    let command = null;
    try { command = JSON.parse(await fs.readFile(mine, "utf8")); } catch { /* not an answer */ }
    await fs.rm(mine, { force: true }).catch(() => {});
    if (verifyCommandSignature(command, key) && live(command, Date.now()) && ["approve", "deny"].includes(command.action) && command.session_id === session
        && command.request_id === pending.request_id && command.action_digest === pending.action_digest) return command.action;
  }
  return null;
}

async function request(api, key, route, { method = "GET", body, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${api.replace(/\/+$/, "")}${route}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw Object.assign(new Error(`remote-control API returned ${response.status}`), { status: response.status });
  return method === "GET" ? response.json() : null;
}

// The journal has one writer. A poll that is still running answers for the next.
const polling = new Map();

export function pollRemoteCommands(options) {
  const { api, key, machineId, runs, journalPath = defaultJournalPath() } = options;
  if (![api, key, machineId, journalPath].every(validString) || !Array.isArray(runs)) return Promise.reject(new Error("remote runner configuration incomplete"));
  if (!polling.has(journalPath)) {
    polling.set(journalPath, poll({ ...options, journalPath }).finally(() => polling.delete(journalPath)));
  }
  return polling.get(journalPath);
}

async function poll({ api, key, machineId, runs, fetchImpl = fetch, run, has, now = Date.now, journalPath }) {
  const clock = typeof now === "function" ? now : () => now;
  const journal = await readJournal(journalPath);
  const { commands } = journal;
  const save = () => writeJournal(journalPath, journal);

  // Report a journaled outcome. If this fails, the next poll tries again.
  const report = async (id) => {
    const entry = commands[id];
    const receipt = { command_id: id, ...(entry.outcome ||= failed(UNCERTAIN)) };
    if (receipt.status !== "delivered") {
      try {
        await request(api, key, REMOTE_RUNNER_ROUTES.receipt, { method: "POST", body: receipt, fetchImpl });
        entry.confirmed = true;
      } catch (error) {
        // The server no longer knows this command, or will never take this
        // receipt. Asking again can't change that.
        if ([400, 404, 409, 410, 422].includes(error.status)) entry.confirmed = true;
      }
    }
    await save().catch(() => { /* The ID is already on disk, so it can't run again. */ });
    return receipt;
  };

  const receipts = [];
  const reported = new Set();
  for (const [id, entry] of Object.entries(commands)) {
    const finished = entry.confirmed || entry.outcome?.status === "delivered";
    if (!finished) {
      receipts.push(await report(id));
      reported.add(id);
    } else if (entry.expires_at + KEEP_FINISHED_MS < clock()) delete commands[id];
  }

  const payload = await request(api, key, REMOTE_RUNNER_ROUTES.poll(machineId), { fetchImpl });
  if (!Array.isArray(payload?.commands)) throw new Error("command response missing commands");
  for (const command of payload.commands) {
    const id = command?.command_id;
    if (!validString(id)) {
      receipts.push({ command_id: null, ...rejected("malformed command missing command_id") });
      continue;
    }
    // Never journal or answer for an unverified command: either would let a
    // forgery use up the real command's ID.
    if (!verifyCommandSignature(command, key)) {
      receipts.push({ command_id: id, ...rejected("invalid signature") });
      continue;
    }
    if (Object.hasOwn(commands, id)) {
      if (!reported.has(id)) receipts.push(await report(id));
      continue;
    }
    // The server expires these itself.
    if (!live(command, clock())) {
      receipts.push({ command_id: id, ...rejected("expired command") });
      continue;
    }
    // On disk before acting, so a crash from here on can't lead to a replay.
    commands[id] = { started_at: new Date(clock()).toISOString(), expires_at: command.expires_at };
    await save();
    commands[id].outcome = live(command, clock())
      ? await executeRemoteCommand(command, { machineId, runs, run, has, api, key, fetchImpl, clock })
      : rejected("command expired before delivery");
    await save().catch(() => {});
    receipts.push(await report(id));
  }
  return receipts;
}

/** One poll for the local coordinator, which starts this file as a separate
 * process: a terminal app can take seconds to answer, and hooks can't wait.
 * Exit code 0 means nothing is left to report. The key arrives on stdin, so
 * it never shows in a process list. */
export async function main(stdin = process.stdin) {
  let text = "";
  for await (const chunk of stdin) text += chunk;
  const options = JSON.parse(text);
  await pollRemoteCommands(options);
  const { commands } = await readJournal(options.journalPath || defaultJournalPath());
  return Object.values(commands).every((entry) => entry.confirmed || entry.outcome?.status === "delivered") ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
}
