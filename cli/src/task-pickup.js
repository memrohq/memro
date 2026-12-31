// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// How an agent gets its next assigned task (#311): from its hook when a turn
// ends, or from the local coordinator when it was already idle. Off unless
// this machine's user ran `memro-cli local tasks on`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { memroHome } from "./home.js";
import { deliverToWindow } from "./remote-runner.js";
import { readState, writeState } from "./status.js";

export const TASK_CHECK_MS = Number(process.env.MEMRO_TASK_CHECK_MS) || 60_000;
export const TASK_TOOLS = { "claude-code": "claude", codex: "codex" };

// Handoff notes this window has already been shown, as "<resource> <note>".
export const notesFile = (session) => path.join(memroHome(), ".memro", "hooks", `notes-${session.replace(/[^\w-]/g, "_")}.json`);
export function firstSighting(session, key) {
  let seen = [];
  try { seen = JSON.parse(fs.readFileSync(notesFile(session), "utf8")); } catch { /* none yet */ }
  if (seen.includes(key)) return false;
  try {
    fs.mkdirSync(path.dirname(notesFile(session)), { recursive: true });
    fs.writeFileSync(notesFile(session), JSON.stringify([...seen, key].slice(-200)));
  } catch { /* shown again next time */ }
  return true;
}
const sighted = (session, key) => { try { return JSON.parse(fs.readFileSync(notesFile(session), "utf8")).includes(key); } catch { return false; } };

// Text from other agents: strip control characters (terminal escapes) before showing it.
export const terminalText = (text) => String(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");

export function startsTasks() {
  try { return JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", "local.json"), "utf8")).start_tasks === true; }
  catch { return false; }
}

const onThisMachine = task => !task.machine || task.machine.toLowerCase() === os.hostname().toLowerCase();

/** The ready tasks this window may take: assigned to it by name, or to any
 * agent of its tool on this machine, in the repo it works in. */
export function tasksFor(tasks, session, tool, repo) {
  const here = os.hostname().toLowerCase();
  const name = (value) => String(value || "").split("/").pop().toLowerCase();
  return !TASK_TOOLS[tool] ? [] : (tasks || []).filter((task) => /^tsk_\w+$/.test(task.id) && task.state === "ready" && (task.assignee === session
    ? onThisMachine(task)
    : task.assignee === "any:" + TASK_TOOLS[tool] && task.machine?.toLowerCase() === here && name(task.repo) === name(repo)));
}

/** Whether the agent's last message leaves the person with a question. */
export const asksPerson = (message) => /[?\uff1f][\s*_`"')\]]*$/.test(String(message || "").trim());

// Match workerDrainThresholdPercent in coordination_budget.go. A window
// with no quota report keeps its existing opt-in behavior. Stop using an
// old limit once its reported reset time has passed.
function canStart(state, now) {
  if (state.state !== "idle" || state.asked !== false || state.auto_task) return false;
  const windows = state.quota_windows?.length ? state.quota_windows : [state.quota];
  return windows.every(quota => !Number.isFinite(quota?.used_percent) || quota.used_percent < 85 || Date.parse(quota.resets_at) <= now);
}

// A failed return belongs to one version of a ready assignment. Never
// retry it after another assignment, even back to the same session.
const assignmentVersion = task => task.assignment_revision ?? task.updated_at;
const returnKey = task => "task-return " + task.id + " " + assignmentVersion(task);
const pendingReturn = (session, task) => task.assignee === session && assignmentVersion(task) != null && sighted(session, returnKey(task));

async function returnTask(api, session, task, assignee) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await api("/coordination/tasks/" + task.id, { assignee, expected_assignee: session, expected_assignment_revision: task.assignment_revision }, "PUT");
      return;
    } catch (err) {
      // A missing or reassigned task is no longer ours to return.
      if (err.status === 404 || err.status === 409) return;
      if (err.status >= 400 && err.status < 500 && ![408, 429].includes(err.status)) break;
    }
  }
  if (assignmentVersion(task) != null) firstSighting(session, returnKey(task));
}

/** Start this window's next task, or return null. Only a task from the
 * machine owner's own account: a teammate's text must not start work here.
 * `api(route, json, method)` calls Memro; `deliver` returns false when the
 * agent certainly didn't get the task. */
export async function takeTask({ api, session, tasks, userId, memory, onStale, deliver = () => true, now = Date.now, minIdleMs = 0 }) {
  // One task after each prompt from the person, so nothing runs on unattended.
  const ready = () => {
    const state = readState(session);
    const at = now();
    return startsTasks() && canStart(state, at) && (!minIdleMs || at - state.at >= minIdleMs);
  };
  if (!userId || !ready()) return null;
  for (const task of tasks.filter((item) => item.created_by?.user_id === userId)) {
    if (pendingReturn(session, task)) {
      const kind = TASK_TOOLS[session.split(":")[0]];
      if (kind) await returnTask(api, session, task, "any:" + kind);
      return null;
    }
    if (sighted(session, "task-start " + task.id)) continue;
    // Load context before changing ownership. A new question or withdrawn
    // opt-in during this lookup then needs no compensating write.
    let note = "";
    try { note = await memory(task.id); } catch { /* optional working memory */ }
    if (!ready()) return null;
    const route = "/coordination/tasks/" + task.id;
    const open = task.assignee !== session;
    let lease, assigned;
    const abandon = async () => {
      if (!lease?.granted) return;
      await api("/coordination/release", { resource: "tasks/" + task.id, session_id: session,
        lease_id: lease.lease_id, status: "abandoned" }).catch(() => {});
    };
    try {
      if (open) {
        // Open to several agents: the lease lets one of them put its name on
        // the task, and the server refuses that once a worker has claimed it.
        lease = await api("/coordination/claim", { resource: "tasks/" + task.id, session_id: session, intent: "starting an assigned task", ttl_seconds: 300 });
        if (lease?.granted !== true) continue;
        const current = await api(route);
        if (current?.state !== "ready" || current.assignee !== task.assignee) {
          onStale?.(task.id);
          await abandon();
          continue;
        }
        assigned = await api(route, { assignee: session, expected_assignee: task.assignee,
          expected_assignment_revision: task.assignment_revision, require_ready: true }, "PUT");
      } else {
        // Named tasks have no conditional PUT. Re-read after memory I/O so
        // neither Stop nor an idle wake can act on the old assignment (#665).
        assigned = await api(route);
      }
    } catch (err) {
      if (!open || err?.status === 404 || err?.status === 409) onStale?.(task.id);
      await abandon();
      continue;
    }
    // Older servers can ignore require_ready. Check the actual write result
    // and return only the revision we just acquired if it was ineligible.
    const ours = assigned?.id === task.id && assigned.assignee === session;
    if (!ours || assigned.created_by?.user_id !== userId || assigned.state !== "ready" ||
        !onThisMachine(assigned) || (open ? !assigned.machine : assignmentVersion(assigned) !== assignmentVersion(task))) {
      onStale?.(task.id);
      if (open && ours && assigned.assignment_revision != null) await returnTask(api, session, assigned, task.assignee);
      await abandon();
      continue;
    }
    // Recheck after the last network call on both the Stop and wake paths.
    if (!ready() || await deliver(assigned, note) === false) {
      if (open) {
        await returnTask(api, session, assigned, task.assignee);
        await abandon();
      }
      return null;
    }
    firstSighting(session, "task-start " + task.id);
    writeState(session, { ...readState(session), auto_task: true });
    return { task: assigned, note };
  }
  return null;
}

/** A record's goal, decisions and latest lines, within about 300 tokens. */
export function workingNote(wm, { others = false, session = "" } = {}) {
  const lines = (wm?.lines || []).filter((l) => !others || l.session !== session);
  if (!lines.length) return "";
  // Chosen by priority (latest goal, last test, last step, then decisions and
  // older steps) so the budget never drops the newest goal; shown in order.
  const last = (kinds, n) => lines.filter((l) => kinds.includes(l.kind)).slice(-n).reverse();
  const ranked = [...last(["goal"], 1), ...last(["test"], 1), ...last(["step"], 1), ...last(["decision", "question"], 4),
    ...last(["tried"], 2), ...last(["step"], 3).slice(1)];
  const text = (l) => `- ${l.kind}: ${terminalText(l.text).replace(/\s+/g, " ").slice(0, 200)}${l.session && l.session !== session ? ` (${terminalText(l.session).slice(0, 60)})` : ""}`;
  const picked = new Set();
  let size = 0;
  for (const l of ranked) {
    const t = text(l);
    if (picked.has(l) || size + t.length > 1200) continue;
    picked.add(l);
    size += t.length;
  }
  return lines.filter((l) => picked.has(l)).map(text).join("\n");
}

const OPENING = "Memro: your next assigned task (";
/** A prompt this module sent: the agent's work, not something the person typed. */
export const isTaskPrompt = (prompt) => String(prompt || "").startsWith(OPENING);

export const startTask = (task, session, memory = "") => [
  `${OPENING}you are ${session}). The user turned on starting assigned tasks on this machine; this one comes from their own account.`,
  `Task ${task.id}: ${terminalText(task.title)}`, `Repo: ${terminalText(task.repo)}`,
  task.paths?.length && `Paths: ${task.paths.map(terminalText).join(", ")}`,
  `Brief: ${terminalText(task.brief).slice(0, 6000)}`,
  // What earlier sessions on this task did and decided (ADR 0056).
  memory && `This task's working memory:\n${memory}`,
  "Start it now, under the same rules and permissions as before. If it doesn't fit this checkout or needs a decision, say so and stop.",
].filter(Boolean).join("\n");

/** Give idle agents their waiting task in a window that can be verified. The
 * rest see the notice at their next prompt. */
export async function wakeIdle({ api: base, key, local, runs, now = Date.now, fetchImpl = fetch, ...programs }) {
  const waiting = runs.filter((run) => {
    const state = readState(run.session_id);
    // A minute of quiet keeps this apart from the check at the turn's end.
    return canStart(state, now()) && now() - state.at >= 60_000;
  });
  if (!waiting.length || !startsTasks()) return [];
  const apiFor = (session) => async (route, json, method = json ? "POST" : "GET") => {
    // Hooks take the same lease from the local coordinator.
    const target = local && (route === "/coordination/claim" || route === "/coordination/release") ? local : { url: base, token: key };
    const response = await fetchImpl(target.url.replace(/\/+$/, "") + route, { method, signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${target.token}`, "X-Session-Id": session, ...(json ? { "Content-Type": "application/json" } : {}) },
      ...(json ? { body: JSON.stringify(json) } : {}) });
    if (!response.ok) throw Object.assign(new Error(`${route}: ${response.status}`), { status: response.status });
    return response.json();
  };
  const api = apiFor(waiting[0].session_id);
  const { tasks } = await api("/coordination/tasks?state=ready");
  const matches = waiting.map((run) => [run, tasksFor(tasks, run.session_id, run.session_id.split(":")[0], run.repo)
    .filter((task) => !sighted(run.session_id, "task-wake " + task.id) || pendingReturn(run.session_id, task))]).filter(([, mine]) => mine.length);
  if (!matches.length) return [];
  const { user_id: userId } = await api("/auth/whoami");
  const woken = [];
  for (const [run, mine] of matches) {
    const session = run.session_id;
    const memory = async (id) => workingNote(await apiFor(session)(`/coordination/working-memory?key=${encodeURIComponent(id)}`).catch(() => null), { session });
    const picked = await takeTask({ api: apiFor(session), session, tasks: mine, userId, memory, now, minIdleMs: 60_000, deliver(next, note) {
      firstSighting(session, "task-wake " + next.id); // one try each
      const sent = deliverToWindow(run, startTask(next, session, note), programs);
      return Boolean(sent) && sent.status !== "rejected"; // unconfirmed counts as sent, or it could start twice
    } });
    if (picked) woken.push({ session, task: picked.task.id });
  }
  return woken;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  try { await wakeIdle(JSON.parse(text)); } catch { process.exitCode = 1; }
}
