// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import { spawnSync } from "./child.js";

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

/** Parse and execute the public task command against /coordination/tasks. */
export async function taskCommand(argv, { api, key, cwd = process.cwd(), humanToken = process.env.MEMRO_HUMAN_SESSION_TOKEN, fetchImpl = fetch, out = console.log } = {}) {
  if (!api || !key) throw new Error("Task commands need a connected Memro account.");
  const [verb, ...args] = argv;
  const call = async (route, { method = "GET", json, key: requestKey = key } = {}) => {
    let response;
    try {
      response = await fetchImpl(`${api}/coordination/tasks${route}`, {
        method,
        headers: { Authorization: `Bearer ${requestKey}`, ...(json ? { "Content-Type": "application/json" } : {}) },
        ...(json ? { body: JSON.stringify(json) } : {}),
      });
    } catch (err) {
      throw new Error(`Couldn't reach ${api}: ${err.message}`);
    }
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = { message: raw }; }
    if (!response.ok) {
      if (response.status === 409 && data?.error === "stale_attempt") throw new Error(`Task attempt changed to ${data.current_attempt_id || "a newer attempt"}; run \`memro task show ${route.split("/")[1]}\` and retry with the current attempt.`);
      if (response.status === 403 && data?.error === "human_session_required") throw new Error("This action needs a signed-in human session; an agent API key cannot answer, review, or recover a task.");
      if (response.status === 400 && data?.error === "dependency_cycle") throw new Error(`Task dependency cycle: ${(data.path || []).join(" -> ")}`);
      throw new Error(data?.message || data?.error || `Memro API returned ${response.status}`);
    }
    return data;
  };
  const humanKey = () => {
    const token = humanToken;
    if (!token) throw new Error("This action needs MEMRO_HUMAN_SESSION_TOKEN from a signed-in human session; agent API keys cannot answer, review, or recover tasks.");
    return token;
  };

  if (verb === "add") {
    const title = args.shift();
    if (!title || title.startsWith("--")) throw new Error('Usage: memro task add "<title>" --repo <repo> [--base <branch|commit>] --brief <text|@file> [--after <id|pr:repo#n>] [--assign <session|any:codex|any:claude>] [--review human|agent|none]');
    const options = {};
    for (let i = 0; i < args.length; i++) {
      const name = args[i];
      if (!["--brief", "--repo", "--base", "--after", "--assign", "--review", "--reviewer", "--machine", "--test", "--requires-tool", "--requires-repo", "--requires-can-commit"].includes(name)) throw new Error(`Unexpected task add argument: ${name}`);
      if (name === "--requires-can-commit") {
        (options.requires ||= {}).can_commit = true;
        continue;
      }
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
      if (name === "--after") (options.after ||= []).push(value);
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
    if (!options.brief) throw new Error("task add needs --brief <text|@file>");
    if (options.brief.startsWith("@")) options.brief = fs.readFileSync(options.brief.slice(1), "utf8");
    if (!options.brief.trim()) throw new Error("Task brief cannot be empty");
    if (options.review && !["human", "agent", "none"].includes(options.review)) throw new Error("--review must be human, agent or none");
    if (options.review === "agent" && !options.reviewer) options.review = "human";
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
    out(task);
    return task;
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
    if (!id || !assignee || assignee.startsWith("--")) throw new Error("Usage: memro task assign <id> <assignee> [--machine <name>]");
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

  const id = args.shift();
  if (!id) throw new Error(`Usage: memro task ${verb || "<list|show|answer|approve|changes>"} <id> [value]`);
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
  if (verb === "answer") {
    const answer = args.join(" ").trim();
    if (!answer) throw new Error('Usage: memro task answer <id> "<text>"');
    const requestKey = humanKey();
    const attempt_id = await currentAttemptID();
    const result = await call(`/${encodeURIComponent(id)}/answer`, { method: "POST", json: { answer, attempt_id }, key: requestKey });
    out(result);
    return result;
  }
  if (verb === "approve" || verb === "changes") {
    const note = args.join(" ").trim();
    const requestKey = humanKey();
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
    if (!["retry", "resume", "cancel"].includes(action) || !attemptId) throw new Error("Usage: memro task recover <id> --action retry|resume|cancel --attempt-id <id> [--note <text>]");
    const result = await call(`/${encodeURIComponent(id)}/recover`, { method: "POST", json: { action, attempt_id: attemptId, ...(note ? { note } : {}) }, key: humanKey() });
    out(result);
    return result;
  }
  throw new Error(`Unknown task command "${verb || ""}". Use add, list, show, assign, answer, approve or changes.`);
}
