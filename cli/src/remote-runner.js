import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { memroHome } from "./home.js";
import { execFile } from "./child.js";

// Keep all provisional S1 route names here so they can be replaced in one place.
export const REMOTE_RUNNER_ROUTES = Object.freeze({
  poll: (machineId) => `/coordination/commands?machine_id=${encodeURIComponent(machineId)}`,
  receipt: "/coordination/commands/receipt",
});

// S1 signs this exact representation. Object keys sort recursively; array order stays intact.
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => item === undefined ? "null" : canonicalJson(item)).join(",")}]`;
  return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

const validString = (value) => typeof value === "string" && value.length > 0;
const defaultJournalPath = () => path.join(memroHome(), ".memro", "remote-command-journal.json");

async function readJournal(file) {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    return data && typeof data === "object" && data.commands && typeof data.commands === "object" ? data : { commands: {} };
  } catch (error) {
    if (error.code === "ENOENT") return { commands: {} };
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

export function verifyCommandSignature(command, secret, now = Date.now()) {
  if (!command || !validString(secret) || !validString(command.signature) || (typeof command.expires_at !== "number" && typeof command.expires_at !== "string")) return false;
  const expiry = typeof command.expires_at === "number" ? command.expires_at : Date.parse(command.expires_at);
  if (!Number.isFinite(expiry) || expiry <= now) return false;
  const { signature, ...signed } = command;
  let encoded;
  try { encoded = canonicalJson(signed); } catch { return false; }
  const expected = createHmac("sha256", secret).update(encoded).digest("hex");
  const supplied = signature.replace(/^sha256=/, "");
  if (!/^[a-f0-9]{64}$/i.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));
}

function runHerdr(args, run = execFile) {
  return new Promise((resolve, reject) => run("herdr", args, { encoding: "utf8", timeout: 15000, windowsHide: true }, (error, stdout) => {
    if (error) reject(error);
    else resolve(String(stdout || ""));
  }));
}

function parseJson(output) {
  const parsed = JSON.parse(output);
  return parsed?.result ?? parsed;
}

/** Execute only a locally verified opted-in target. All adapters fail closed. */
export async function executeRemoteCommand(command, { machineId, runs, runHerdrCli = runHerdr }) {
  if (!command || !validString(machineId) || !Array.isArray(runs)) return { status: "rejected", reason: "runner identity unavailable" };
  if (command.machine_id !== machineId) return { status: "rejected", reason: "command targets another machine" };
  if (!validString(command.run_id) || !validString(command.agent_id) || !validString(command.session_id) || !validString(command.generation)) return { status: "rejected", reason: "incomplete target identity" };
  const target = runs.find((item) => item.run_id === command.run_id && item.agent_id === command.agent_id && item.session_id === command.session_id && item.generation === command.generation);
  if (!target || target.machine_id !== machineId || target.team_control !== true) return { status: "rejected", reason: "run is not opted in on this machine" };
  if (command.action === "approve" || command.action === "deny") {
    if (!validString(command.request_id) || !validString(command.action_digest) || !Array.isArray(target.delegates) || !target.delegates.includes(command.sender_id)) return { status: "rejected", reason: "approval delegation unavailable" };
    return { status: "rejected", reason: "approval adapter unavailable" };
  }
  if (command.action === "stop") return { status: "rejected", reason: "stop adapter unavailable" };
  if (command.action !== "prompt" || !validString(command.text)) return { status: "rejected", reason: "unsupported or incomplete action" };
  const workspace = target.workspace;
  if (!workspace || workspace.kind !== "herdr" || workspace.verified !== true || !validString(workspace.id) || !validString(target.pane_id)) return { status: "rejected", reason: "verified herdr target unavailable" };
  try {
    const output = await runHerdrCli(["agent", "list", ...(target.session_name ? ["--session", target.session_name] : []), "--json"]);
    const agents = parseJson(output);
    const found = (Array.isArray(agents) ? agents : agents.agents || []).find((agent) => agent.pane_id === target.pane_id);
    const session = found?.agent_session?.value ?? found?.agent_session?.id ?? found?.session_id;
    if (!found || session !== target.session_id || (found.generation && found.generation !== target.generation)) return { status: "rejected", reason: "herdr target identity changed" };
    await runHerdrCli(["agent", "prompt", target.pane_id, command.text, ...(target.session_name ? ["--session", target.session_name] : [])]);
    return { status: "applied", reason: "herdr accepted prompt" };
  } catch (error) {
    return { status: "rejected", reason: `herdr failed: ${error.message}` };
  }
}

async function request(api, key, route, { method = "GET", body, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${api.replace(/\/+$/, "")}${route}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`remote-control API returned ${response.status}`);
  if (response.status === 204) return {};
  return response.json();
}

async function postReceipt(api, key, receipt, fetchImpl) {
  await request(api, key, REMOTE_RUNNER_ROUTES.receipt, { method: "POST", body: receipt, fetchImpl });
}

export async function pollRemoteCommands({ api, key, secret, machineId, runs, fetchImpl = fetch, runHerdrCli, now = Date.now(), journalPath = defaultJournalPath() }) {
  if (!validString(api) || !validString(key) || !validString(secret) || !validString(machineId) || !Array.isArray(runs) || !validString(journalPath)) throw new Error("remote runner configuration incomplete");
  const journal = await readJournal(journalPath);
  const receipts = [];

  // Anything left without a confirmed receipt predates this poll (or a crash). It is never replayed.
  for (const [commandId, entry] of Object.entries(journal.commands)) {
    if (entry.receipt) continue;
    const receipt = { command_id: commandId, status: "rejected", reason: "uncertain outcome after runner restart; command was not retried" };
    await postReceipt(api, key, receipt, fetchImpl);
    journal.commands[commandId] = { ...entry, receipt: true, receipt_result: receipt };
    await writeJournal(journalPath, journal);
    receipts.push(receipt);
  }

  const payload = await request(api, key, REMOTE_RUNNER_ROUTES.poll(machineId), { fetchImpl });
  if (!Array.isArray(payload.commands)) throw new Error("command response missing commands");
  for (const command of payload.commands) {
    const commandId = command?.command_id;
    if (!validString(commandId)) {
      const receipt = { command_id: null, status: "rejected", reason: "malformed command missing command_id" };
      try { await postReceipt(api, key, receipt, fetchImpl); } catch { /* No ID exists for a correlated retry; continue with other commands. */ }
      receipts.push(receipt);
      continue;
    }
    if (journal.commands[commandId]) {
      const entry = journal.commands[commandId];
      let receipt = entry.receipt_result;
      if (!entry.receipt) {
        receipt = { command_id: commandId, status: "rejected", reason: "uncertain outcome after runner restart; command was not retried" };
        try {
          await postReceipt(api, key, receipt, fetchImpl);
          journal.commands[commandId] = { ...entry, receipt: true, receipt_result: receipt };
          await writeJournal(journalPath, journal);
        } catch { /* Leave it pending so a later poll reports uncertainty again. */ }
      } else {
        try { await postReceipt(api, key, receipt, fetchImpl); } catch { /* Existing journal entry prevents replay. */ }
      }
      receipts.push(receipt || { command_id: commandId, status: "rejected", reason: "journaled command was not replayed" });
      continue;
    }

    // Claim the ID durably before validating or acting: malformed/expired IDs cannot be replayed.
    journal.commands[commandId] = { receipt: false, started_at: new Date(now).toISOString() };
    await writeJournal(journalPath, journal);
    let result;
    if (!verifyCommandSignature(command, secret, now)) result = { status: "rejected", reason: "invalid signature or expired command" };
    else result = await executeRemoteCommand(command, { machineId, runs, runHerdrCli });
    const receipt = { command_id: commandId, status: result.status, reason: result.reason };
    try {
      await postReceipt(api, key, receipt, fetchImpl);
      journal.commands[commandId] = { receipt: true, receipt_result: receipt, started_at: journal.commands[commandId].started_at };
      await writeJournal(journalPath, journal);
    } catch { /* Leave the ID journaled without a receipt; it is uncertain on the next poll. */ }
    receipts.push(receipt);
  }
  return receipts;
}