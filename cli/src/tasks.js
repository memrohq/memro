// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { spawnSync } from "./child.js";

export function normalizeTaskPaths(value, repo) {
  return [...new Set(String(value || "").split(",").map((entry) => {
    let normalized = entry.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    normalized = normalized.replace(/\/+/g, "/");
    if (repo && normalized.startsWith(`${repo}/`)) normalized = normalized.slice(repo.length + 1);
    return normalized;
  }).filter(Boolean))];
}

export function overlapLines(overlaps = []) {
  return overlaps.map((item) => {
    const actor = item.id || (item.kind === "task" ? "Another task" : "Another agent");
    const machine = item.machine ? ` on ${item.machine}` : "";
    const branch = item.branch ? ` (branch ${item.branch})` : "";
    const title = item.title ? `'${item.title}'` : "other work";
    const shares = item.shared_paths?.length ? ` — shares ${item.shared_paths.join(", ")}` : " — similar title";
    return stripVTControlCharacters(`${actor}${machine}${branch} is already doing ${title}${shares}`).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  });
}

function defaultTargetBranch(cwd) {
  const symbolic = spawnSync("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd, encoding: "utf8" });
  if (symbolic.status === 0 && symbolic.stdout.trim()) {
    return symbolic.stdout.trim().replace(/^origin\//, "");
  }
  for (const branch of ["main", "master"]) {
    const found = spawnSync("git", ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], { cwd, encoding: "utf8" });
    if (found.status === 0) return branch;
  }
  const current = spawnSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" });
  if (current.status === 0 && current.stdout.trim()) return current.stdout.trim();
  throw new Error("Couldn't determine the repo's target branch; pass --base <branch|commit>.");
}

const OPEN_TASK = new Set(["queued", "ready", "blocked", "needs_attention"]);
const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

/** A GitHub PR's state from gh: { state: MERGED|CLOSED|OPEN, commit }, or null when gh can't tell. */
export function githubPRState(url) {
  const r = spawnSync("gh", ["pr", "view", url, "--json", "state,mergeCommit"], { encoding: "utf8", timeout: 15000 });
  if (r.status !== 0) return null;
  try {
    const data = JSON.parse(r.stdout);
    return { state: data.state, commit: data.mergeCommit?.oid || "" };
  } catch {
    return null;
  }
}

/** Finish open tasks whose linked PR merged (completed) or closed unmerged (cancelled) (#324). */
export async function syncTaskPRs({ api, key, repo, fetchImpl = fetch, prState = githubPRState, limit = 25, onTasks } = {}) {
  const query = repo ? `?repo=${encodeURIComponent(repo)}` : "";
  const res = await fetchImpl(`${api}/coordination/tasks${query}`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) return [];
  const data = await res.json();
  const finished = [];
  const tasks = (data?.tasks || []).filter((t) => OPEN_TASK.has(t.state) && PR_URL.test(t.result?.pr_url || "")).slice(0, limit);
  for (const task of tasks) {
    const pr = prState(task.result.pr_url);
    if (pr?.state !== "MERGED" && pr?.state !== "CLOSED") continue;
    const body = pr.state === "MERGED"
      ? { state: "completed", pr_url: task.result.pr_url, ...(pr.commit ? { merge_commit: pr.commit } : {}) }
      : { state: "cancelled", pr_url: task.result.pr_url, note: "PR closed without merging" };
    const done = await fetchImpl(`${api}/coordination/tasks/${encodeURIComponent(task.id)}/finish`, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (done.ok) finished.push({ id: task.id, title: task.title, state: body.state, pr: task.result.pr_url });
  }
  // Reuse the scoped list for advisory checks without another request.
  onTasks?.(data?.tasks || []);
  return finished;
}

/** Parse and execute the public task command against /coordination/tasks. */
// `session` names the agent running the command, so the server can tell it
// when a task it handed out is done and tell its worker the review (#492).
export async function taskCommand(argv, { api, key, onAssigned, cwd = process.cwd(), humanToken = process.env.MEMRO_HUMAN_SESSION_TOKEN, session = "", project = "", fetchImpl = fetch, readPRs, out = console.log, warn = console.error } = {}) {
  if (!api || !key) throw new Error("Task commands need a connected Memro account.");
  const [verb, ...args] = argv;
  const call = async (route, { method = "GET", json, key: requestKey = key } = {}) => {
    let response;
    try {
      response = await fetchImpl(`${api}/coordination/tasks${route}`, {
        method,
        headers: { Authorization: `Bearer ${requestKey}`, ...(session && requestKey === key ? { "X-Session-Id": session } : {}), ...(json ? { "Content-Type": "application/json" } : {}) },
        ...(json ? { body: JSON.stringify(json) } : {}),
      });
    } catch (err) {
      throw new Error(`Couldn't reach ${api}: ${err.message}`);
    }
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = { message: raw }; }
    if (!response.ok) {
      if (response.status === 409 && data?.error === "possible duplicate work" && Array.isArray(data.overlaps)) {
        const lines = overlapLines(data.overlaps);
        throw new Error(["Possible duplicate work. Check the existing work before assigning another task.", ...lines].join("\n"));
      }
      if (response.status === 409 && data?.error === "stale_attempt") throw new Error(`Task attempt changed to ${data.current_attempt_id || "a newer attempt"}; run \`${cliCommand()} task show ${route.split("/")[1]}\` and retry with the current attempt.`);
      if (response.status === 403 && data?.error === "human_session_required") throw new Error("This action needs a signed-in human session; an agent API key cannot answer, review, or recover a task.");
      if (response.status === 400 && data?.error === "dependency_cycle") throw new Error(`Task dependency cycle: ${(data.path || []).join(" -> ")}`);
      throw new Error(data?.message || data?.error || `Memro API returned ${response.status}`);
    }
    return data;
  };
  const humanKey = () => {
    const token = humanToken;
    if (!token) throw new Error(`This needs you signed in as yourself: run \`${cliCommand()} login\` (or set MEMRO_HUMAN_SESSION_TOKEN). Agent API keys cannot answer, review or recover tasks.`);
    return token;
  };

  // Assignment is durable before a best-effort wake. Never retry a write
  // because a terminal was unavailable or its prompt result was ambiguous.
  const assigned = async (task, expected) => {
    out(task);
    if (!onAssigned || !expected || expected !== task?.assignee || expected === session ||
        !/^[a-z][a-z0-9_-]*:[\w-]+$/i.test(expected) || /^(any|key|person|sig):/i.test(expected) ||
        task.state !== "ready" || task.attempt || !/^tsk_\w+$/.test(task.id)) return task;
    try { if (await onAssigned(task)) return task; } catch { /* still assigned */ }
    warn(`Assigned but not started. Check the Tasks tab in ${cliCommand()} board.`);
    return task;
  };

  if (verb === "add") {
    const title = args.shift();
    if (!title || title.startsWith("--")) throw new Error(`Usage: ${cliCommand()} task add "<title>" --repo <repo> [--base <branch|commit>] --brief <text|@file> [--after <id|pr:repo#n>] [--paths a,b] [--assign <session|person:UUID|any:codex|any:claude>] [--review human|agent|none]`);
    const options = {};
    for (let i = 0; i < args.length; i++) {
      const name = args[i];
      if (!["--brief", "--repo", "--base", "--paths", "--after", "--assign", "--review", "--reviewer", "--machine", "--test", "--requires-tool", "--requires-repo", "--requires-can-commit"].includes(name)) throw new Error(`Unexpected task add argument: ${name}`);
      if (name === "--requires-can-commit") {
        (options.requires ||= {}).can_commit = true;
        continue;
      }
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
      if (name === "--after") (options.after ||= []).push(value);
      else if (name === "--paths") (options.paths ||= []).push(value);
      else if (name === "--brief") options.brief = value;
      else if (name === "--repo") options.repo = value;
      else if (name === "--base") options.base = value;
      else if (name === "--assign") options.assignee = value;
      else if (name === "--review") options.review = value;
      else if (name === "--reviewer") options.reviewer = value;
      else if (name === "--machine") options.machine = value;
      else if (name === "--test") options.test_command = value;
      else if (name === "--requires-tool") (options.requires ||= {}).tool = value;
      else if (name === "--requires-repo") ((options.requires ||= {}).repos ||= []).push(value);
    }
    if (options.paths) {
      const paths = normalizeTaskPaths(options.paths.join(","), options.repo);
      const outside = p => /^(?:\/|[a-z]:)/i.test(p) || p.split("/").some(part => part === "." || part === "..");
      if (!paths.length || paths.some(outside)) {
        throw new Error("--paths needs repository-relative files or directories, separated by commas");
      }
      options.paths = paths;
    }
    if (!options.brief) throw new Error("task add needs --brief <text|@file>");
    if (options.brief.startsWith("@")) options.brief = fs.readFileSync(options.brief.slice(1), "utf8");
    if (!options.brief.trim()) throw new Error("Task brief cannot be empty");
    if (options.review && !["human", "agent", "none"].includes(options.review)) throw new Error("--review must be human, agent or none");
    if (options.assignee?.startsWith("any:") && !options.requires?.tool) {
      (options.requires ||= {}).tool = options.assignee.slice(4);
    }
    if (!options.base && !(options.after?.length)) options.base = defaultTargetBranch(cwd);
    options.test_command ??= null;
    options.requires = {
      tool: options.requires?.tool || null,
      repos: options.requires?.repos?.length ? options.requires.repos : null,
      can_commit: options.requires?.can_commit === true ? true : null,
    };
    if (options.reviewer) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.reviewer)) {
        throw new Error("--reviewer must be a human user UUID");
      }
      if (options.review && options.review !== "human") throw new Error("--reviewer requires --review human");
      options.review ||= "human";
    }
    const task = await call("", { method: "POST", json: { title, ...options } });
    return assigned(task, options.assignee);
  }

  if (verb === "list") {
    const params = new URLSearchParams();
    for (let i = 0; i < args.length; i++) {
      const key = args[i].replace(/^--/, "");
      if (!["repo", "state", "assignee"].includes(key)) throw new Error(`Unknown task list filter: ${args[i]}`);
      const value = args[++i];
      if (!value) throw new Error(`${args[i - 1]} needs a value`);
      params.set(key, value);
    }
    const result = await call(`${params.size ? `?${params}` : ""}`);
    out(result);
    return result;
  }

  if (verb === "assign") {
    const id = args.shift();
    const assignee = args.shift();
    if (!id || !assignee || assignee.startsWith("--")) throw new Error(`Usage: ${cliCommand()} task assign <id> <assignee> [--machine <name>]`);
    let machine;
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== "--machine") throw new Error(`Unexpected task assign argument: ${args[i]}`);
      if (machine !== undefined) throw new Error("task assign accepts --machine once");
      machine = args[++i];
      if (!machine || machine.startsWith("--")) throw new Error("--machine needs a value");
    }
    const result = await call(`/${encodeURIComponent(id)}`, {
      method: "PUT", json: { assignee, ...(machine !== undefined ? { machine } : {}) },
    });
    return assigned(result, assignee);
  }

  if (verb === "queue") {
    const { taskQueue } = await import("./task-queue.js");
    const result = await taskQueue(args, { api, key, cwd, fetchImpl, readPRs, call });
    out(result);
    return result;
  }

  if (verb === "graph") {
    const params = new URLSearchParams();
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== "--repo") throw new Error(`Unknown task graph argument: ${args[i]}`);
      const repo = args[++i];
      if (!repo) throw new Error("--repo needs a value");
      params.set("repo", repo);
    }
    const result = await call(`/graph${params.size ? `?${params}` : ""}`);
    out(result);
    return result;
  }

  if (verb === "sync") {
    const finished = await syncTaskPRs({ api, key, fetchImpl });
    out(finished.length ? finished.map((t) => `${t.state === "completed" ? "Completed" : "Cancelled"} ${t.id}: ${t.title} (${t.pr})`).join("\n") : "No linked PRs have merged or closed.");
    return finished;
  }

  const id = args.shift();
  if (!id) throw new Error(`Usage: ${cliCommand()} task ${verb || "<list|show|answer|approve|changes>"} <id> [value]`);
  if (verb === "suggest") {
    if (args.length || !/^tsk_[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`Usage: ${cliCommand()} task suggest <id>`);
    const result = await call(`/${encodeURIComponent(id)}?suggest=true`);
    if (!Array.isArray(result?.suggestions)) throw new Error("This server does not support task suggestions.");
    out(result);
    return result;
  }
  if (verb === "show") {
    const result = await call(`/${encodeURIComponent(id)}`);
    out(result);
    return result;
  }
  const currentAttemptID = async () => {
    const task = await call(`/${encodeURIComponent(id)}`);
    const attemptID = task?.attempt?.attempt_id;
    if (!attemptID) throw new Error(`Task ${id} has no current attempt; refresh the task and retry.`);
    return attemptID;
  };
  if (verb === "link") {
    const url = args.shift();
    if (!url || !PR_URL.test(url)) throw new Error(`Usage: ${cliCommand()} task link <id> <https://github.com/owner/repo/pull/N>`);
    const result = await call(`/${encodeURIComponent(id)}`, { method: "PUT", json: { pr_url: url } });
    out(result);
    return result;
  }
  // Finishing the task notifies its creator. Retry only the separate,
  // deduplicated promotion so a temporary error cannot resend that notice.
  const saveDecisions = async (retry) => {
    const response = await fetchImpl(`${api}/coordination/working-memory/finish`, {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ key: id, ...(project ? { project_id: project } : {}) }),
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (response?.status === 404 && (await response.text()).trim() === "No working memory for that key") {
      if (retry) throw new Error("No working memory remains for this task.");
      return;
    }
    if (!response?.ok) throw new Error(response ? `HTTP ${response.status}` : "connection failed");
    const receipt = await response.json().catch(() => null);
    if (!Number.isSafeInteger(receipt?.promoted) || receipt.promoted < 0) throw new Error("No decision save receipt.");
    return receipt;
  };
  if (verb === "retry-decisions") {
    if (args.length || !/^tsk_\w+$/.test(id)) throw new Error(`Usage: ${cliCommand()} task retry-decisions <id>`);
    const task = await call(`/${id}`);
    if (!["completed", "cancelled"].includes(task?.state)) throw new Error("Only a finished task can retry saving decisions.");
    const saved = await saveDecisions(true);
    out(saved);
    return saved;
  }
  if (verb === "done") {
    const json = { state: "completed" };
    for (let i = 0; i < args.length; i++) {
      const name = args[i];
      if (name === "--cancel") { json.state = "cancelled"; continue; }
      const value = args[++i];
      if (!["--pr", "--commit", "--note"].includes(name)) throw new Error(`Unexpected task done argument: ${name}`);
      if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
      if (name === "--pr") json.pr_url = value;
      else if (name === "--commit") json.merge_commit = value;
      else json.note = value;
    }
    const result = await call(`/${encodeURIComponent(id)}/finish`, { method: "POST", json });
    if (/^tsk_\w+$/.test(id)) {
      try { await saveDecisions(false); }
      catch {
        warn(`Task ${id} finished, but saving its decisions was not confirmed. Retry in this repository with \`${cliCommand()} task retry-decisions ${id}\`.`);
      }
    }
    out(result);
    return result;
  }
  if (verb === "answer") {
    const answer = args.join(" ").trim();
    if (!answer) throw new Error(`Usage: ${cliCommand()} task answer <id> "<text>"`);
    const requestKey = humanKey();
    const attempt_id = await currentAttemptID();
    const result = await call(`/${encodeURIComponent(id)}/answer`, { method: "POST", json: { answer, attempt_id }, key: requestKey });
    out(result);
    return result;
  }
  if (verb === "approve" || verb === "changes") {
    const note = args.join(" ").trim();
    // An agent may send back a review "agent" task it created; approving is a person's.
    const requestKey = verb === "changes" && !humanToken && session ? key : humanKey();
    const attempt_id = await currentAttemptID();
    const result = await call(`/${encodeURIComponent(id)}/review`, {
      method: "POST",
      json: { decision: verb === "approve" ? "approve" : "changes", attempt_id, ...(note ? { note } : {}) },
      key: requestKey,
    });
    out(result);
    return result;
  }
  if (verb === "recover") {
    if (!args.length) {
      const preview = await call(`/${encodeURIComponent(id)}/recover`);
      if (preview.suggest_retry === true && /^tsk_[a-zA-Z0-9]+$/.test(id) && /^att_[a-zA-Z0-9]+$/.test(preview.attempt_id)) {
        preview.retry_command = `${cliCommand()} task recover ${id} --action retry --attempt-id ${preview.attempt_id}`;
      }
      out(preview);
      return preview;
    }
    let action = "", attemptId = "", note = "";
    for (let i = 0; i < args.length; i++) {
      const name = args[i];
      const value = args[++i];
      if (!value) throw new Error(`${name} needs a value`);
      if (name === "--action") action = value;
      else if (name === "--attempt-id") attemptId = value;
      else if (name === "--note") note = value;
      else throw new Error(`Unexpected task recover argument: ${name}`);
    }
    if (!["retry", "resume", "cancel"].includes(action) || !attemptId) throw new Error(`Usage: ${cliCommand()} task recover <id> --action retry|resume|cancel --attempt-id <id> [--note <text>]`);
    const result = await call(`/${encodeURIComponent(id)}/recover`, { method: "POST", json: { action, attempt_id: attemptId, ...(note ? { note } : {}) }, key: humanKey() });
    out(result);
    return result;
  }
  throw new Error(`Unknown task command "${verb || ""}". Use add, list, show, assign, graph, queue, link, done, sync, answer, approve or changes.`);
}
