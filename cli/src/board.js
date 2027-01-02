// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Read-only views of reconciled agentRows. No process probes, Git calls or
// age-based state transitions: a quiet terminal can still be alive.
import fs from "node:fs";
import { stripVTControlCharacters } from "node:util";
import os from "node:os";
import { c, columns, fit, visibleLength } from "./ui.js";
import { TOOLS, redactTask, untagged, whereOf, machineOf } from "./hook.js";

const platforms = { win32: "Windows", windows: "Windows", mac: "macOS", darwin: "macOS", macos: "macOS", linux: "Linux" };
const text = (s) => typeof s === "string" ? redactTask(stripVTControlCharacters(s)
  .replace(/\bmemro_sk_[\w-]+/gi, "[redacted]")
  .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
  .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")).trim() : "";
export { text as terminalLabel };

function commandPreview(value) {
  if (typeof value !== "string") return "";
  // Split before text() normalizes controls. Older hooks already flattened
  // line breaks, so stop at a PowerShell here-string opener in those reports.
  const line = text(value.split(/[\r\n\u2028\u2029]/, 1)[0]).replace(/(^|[\s=])(@['"])\s+.+$/, "$1$2…");
  const chars = Array.from(line);
  return chars.length > 80 ? chars.slice(0, 79).join("") + "…" : line;
}

const decode = (s) => { try { return decodeURIComponent(s); } catch { return ""; } };
const list = (value) => Array.isArray(value) ? value : [];
const unique = (values) => [...new Set(values.map(text).filter(Boolean))];
const date = (time) => Date.parse(time) || 0;
function elapsed(at, now) {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  return s < 60 ? s + "s" : s < 3600 ? Math.floor(s / 60) + "m" :
    s < 86400 ? Math.floor(s / 3600) + "h" : Math.floor(s / 86400) + "d";
}
function age(at, now) {
  return at ? elapsed(at, now) + " ago" : "unknown age";
}

// Flag the age of the report without inferring that the agent stopped.
// A coordinator may refresh a lease while its agent has stopped reporting.
function lastActivity(a, now) {
  return a.eventAt > 0 && a.eventAt <= now ? a.eventAt : a.at;
}

function staleWorking(a, now) {
  return a.state === "working" && lastActivity(a, now) > 0 && now - lastActivity(a, now) > 10 * 60_000;
}

const legacyStates = /^(working|idle|done|waiting for you|waiting_for_you|finished|stopped|crashed|offline)\b/i;
// Use only host metadata. A hold says nothing about the agent's state.
export function claimMachine(claim) {
  const reason = text(claim.reason || claim.intent);
  const checkout = text(claim.status?.checkout) || whereOf(reason);
  return text(claim.status?.machine) || text(machineOf(reason)) ||
    (/^(?:[a-z]:[\\/]|[\\/])/i.test(checkout) && checkout.match(/@([^@]+)$/)?.[1]) || text(claim.machine);
}

function symbolSummary(status, full) {
  const { changed_symbols: changed, used_symbols: used } = status;
  if (!Array.isArray(changed) || !Array.isArray(used)) return "";
  const contracts = changed.filter(item => item?.contract_changed === true).length;
  const dropped = [status.changed_symbols_dropped, status.used_symbols_dropped]
    .reduce((n, value) => n + (Number.isSafeInteger(value) && value > 0 ? value : 0), 0);
  if (!full && !changed.length && !used.length && !dropped) return "";
  return changed.length + " changed (" + contracts + " contract), " + used.length + " used" +
    (dropped ? " (" + dropped + " omitted)" : "");
}

function describe(session, { status: claim, files, holdHost, runningTask }) {
  const status = claim?.status || {};
  const reason = text(claim?.reason);
  const local = !claim?.resource && reason.endsWith(" (local hook)");
  const label = untagged(reason);
  const host = (claim && claimMachine(claim)) || holdHost || (local ? os.hostname() : "");
  const reportedState = (text(status.state) || label.match(legacyStates)?.[1] || "unknown").toLowerCase().replaceAll(" ", "_");
  const state = reportedState === "done" ? "idle" : reportedState;
  const osName = text(status.platform).toLowerCase();
  const platform = Object.hasOwn(platforms, osName) ? platforms[osName] : "";
  const tags = reason.slice(label.length);
  const legacyFiles = (tags.match(/\[memro-files:([^\]]*)\]/)?.[1] || "").split(",").map(decode);
  const changed = Array.isArray(status.changed_files)
    ? status.changed_files.map((f) => typeof f === "string" ? f : f?.path) : legacyFiles;
  const oldTask = label.split(" — ").slice(1).join(" — ");
  return {
    session: text(session), tool: text(status.tool) || text(session.split(":")[0]), state, local,
    eventAt: Number.isSafeInteger(status.event_at_ms) ? status.event_at_ms : 0,
    workspace: ["herdr", "orca", "t3"].includes(status.workspace?.kind) ? status.workspace.kind : "",
    verified: status.workspace?.verified === true,
    host, platform, hook: text(status.hook), at: date(claim?.heartbeat_at || claim?.created_at),
    task: text(status.task) || oldTask, runningTask: text(runningTask), repo: text(status.repo) || label.split(" — ")[0].split(" · ")[1],
    branch: text(status.branch) || text(decode(tags.match(/\[memro-branch:([^\]]*)\]/)?.[1] || "")),
    changed: unique(changed), files: unique(files), results: status.results || {}, trust: ["authenticated", "isolated"].includes(status.trust) ? status.trust : "", git_error: text(status.git_error).slice(0, 200), status,
    waiting: text(status.waiting_reason), step: commandPreview(status.now), sync: text(claim?.sync_mode),
    reported: !!claim?.resource, quota: status.quota,
  };
}

// "85% of weekly limit used · resets in 2d", so work can move before a limit (#296).
export function quotaLine(quota, now = Date.now()) {
  const used = Number(quota?.used_percent);
  if (!Number.isFinite(used)) return "";
  const minutes = Number(quota.window_minutes);
  const window = minutes === 10080 ? "weekly" : minutes === 1440 ? "daily" : minutes > 0 && minutes % 60 === 0 ? minutes / 60 + "-hour" : "";
  const resets = date(quota.resets_at);
  const left = resets && resets > now ? Math.ceil((resets - now) / 3600_000) : 0;
  return [`${Math.round(used)}% of ${window ? window + " " : ""}limit used${used >= 100 ? " (limit reached)" : ""}`,
    left && "resets in " + (left < 48 ? left + "h" : Math.round(left / 24) + "d")].filter(Boolean).join(" · ");
}

function groups(rows, machines) {
  const hosts = new Map();
  for (const [session, item] of rows) {
    const agent = describe(session, item);
    if (machines && !agent.reported) continue;
    const key = agent.host.toLowerCase();
    if (!hosts.has(key)) hosts.set(key, []);
    hosts.get(key).push(agent);
  }
  return [...hosts.values()]
    .map((agents) => agents.sort((a, b) => b.at - a.at || a.session.localeCompare(b.session)))
    .sort((a, b) => b[0].at - a[0].at || a[0].host.localeCompare(b[0].host));
}

const build = /^(\d+\.\d+\.\d+)\+([0-9a-f]{12})$/;

// Until every version of connect stamps its hooks, some reporting clients
// have no build metadata. Don't infer a particular old release from silence.
export async function boardVersion() {
  if (fs.existsSync(new URL("./hook-version.js", import.meta.url))) {
    const { expectedHookVersion } = await import("./hook-version.js");
    const expected = expectedHookVersion();
    if (build.test(expected)) return expected;
  }
  return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

function hookInfo(hooks, expected) {
  const reported = unique(hooks.filter((h) => build.test(h)));
  const missing = hooks.some((h) => !build.test(h));
  const current = expected.split("+")[0];
  const older = reported.some((h) => h.split("+")[0].localeCompare(current, "en", { numeric: true }) < 0);
  const different = build.test(expected) && reported.some((h) => h.startsWith(current + "+") && h !== expected);
  if (missing) reported.push("unverified");
  const warning = older ? "out of date" : different ? "different build" : "";
  const advice = warning || missing ? " · run npx memro-cli connect there" : "";
  return ["hook " + reported.join(", "), warning].filter(Boolean).join(" · ") + advice;
}

function heading(agents, now) {
  const name = agents[0].host || "Machine not reported";
  const platform = agents.find((a) => a.platform)?.platform || "OS not reported";
  return agents[0].at ? `${name} · ${platform} · last seen ${age(agents[0].at, now)}` : name;
}

export function renderMachines(rows, now, expected) {
  return groups(rows, true).map((agents) => {
    const counts = new Map();
    for (const agent of agents) {
      const state = staleWorking(agent, now) ? "working (stale)" : agent.state;
      counts.set(state, (counts.get(state) || 0) + 1);
    }
    const totals = [...counts].map(([state, n]) => n + " " + state.replaceAll("_", " ")).join(", ");
    return heading(agents, now) + " · " + totals + "\n  " + hookInfo(agents.map((a) => a.hook), expected);
  }).join("\n\n") || "No machine has an active agent status on this account.";
}

const pull = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;
const prUrl = (url) => typeof url === "string" && pull.test(url);

// Hooks report historical URLs, including PRs another session later merged.
// Check only canonical GitHub references in one bounded read. Unknown stays
// out of the compact view, and --full always works without GitHub.
export async function openAgentPRs(rows, run) {
  const urls = new Set();
  for (const { status } of rows.values()) {
    const results = status?.status?.results;
    const last = results?.last_pr;
    for (const url of [last?.url, ...list(results?.prs).slice(0, 10)]) {
      if (prUrl(url) && url.length <= 240 && !(last?.action === "merged" && url === last.url)) urls.add(url);
      if (urls.size === 40) break;
    }
    if (urls.size === 40) break;
  }
  const refs = [...urls];
  if (!refs.length) return new Set();
  const fields = refs.map((url, i) => {
    const [, owner, repo, number] = url.match(pull);
    return `r${i}:repository(owner:"${owner}",name:"${repo}"){pullRequest(number:${number}){state}}`;
  });
  try {
    const data = await run(`query { ${fields.join(" ")} }`);
    return new Set(refs.filter((_, i) => data?.["r" + i]?.pullRequest?.state === "OPEN"));
  } catch { return new Set(); }
}

function fileList(files, width) {
  if (files.length <= 3 && visibleLength(files.join(", ")) <= width) return files.join(", ");
  const count = Math.min(3, files.length);
  const prefix = count + (count === 1 ? " file: " : " files: ");
  const more = files.length > count ? " +" + (files.length - count) + " more" : "";
  const room = Math.floor((width - prefix.length - more.length - (count - 1) * 2) / count);
  if (room < 2) return files.length + (files.length === 1 ? " file" : " files");
  return prefix + files.slice(0, count).map(file => fit(file, room)).join(", ") + more;
}

function renderAgent(a, now, { full, width, openPRs }) {
  const idle = !full && a.state === "idle" && a.task && !a.runningTask && !a.waiting;
  const label = a.reported || a.local ? a.state.replaceAll("_", " ") : "no recent hook status";
  const paint = a.state === "working" ? c.green : a.state === "waiting_for_you" ? c.yellow : c.dim;
  const state = full ? label : paint(label) + (idle ? " · last task done" : "");
  const at = lastActivity(a, now);
  const updated = staleWorking(a, now) ? "stale " + elapsed(at, now) : at && age(at, now);
  // Shown only when the server verified more than a name the agent chose (ADR 0055).
  const lines = [[a.session, TOOLS[a.tool]?.name || a.tool, a.trust && "identity " + a.trust, state + (a.local ? " (local hook)" : ""), updated,
    a.sync && "sync " + a.sync].filter(Boolean).join(" · ")];
  if (a.eventAt > 0 && a.eventAt <= now && a.at && a.at - a.eventAt > 30_000) {
    lines.push("Last agent event " + age(a.eventAt, now) + " · heartbeat " + age(a.at, now));
  }
  if (a.workspace && a.state === "idle") {
    lines.push(a.workspace + (a.verified ? " · verified workspace" : " · unverified workspace, inbox only"));
  }
  if (!full && a.runningTask) lines.push("Task  " + a.runningTask);
  else if (a.task && !idle) lines.push("Task  " + a.task);
  if (a.repo || a.branch) lines.push([a.repo, a.branch && "branch " + a.branch].filter(Boolean).join(" · "));
  if (a.waiting) lines.push("Waiting  " + a.waiting);
  if (a.step && a.step !== a.task && (full || (!idle && !/^PR (opened|updated|merged) https:\/\/github\.com\//.test(a.step)))) lines.push("Last step  " + a.step);
  if (a.changed.length) lines.push("Changed  " + (full ? a.changed.join(", ") : fileList(a.changed, width - 13)));
  else if (Number.isInteger(a.results.files_changed) && a.results.files_changed > 0) lines.push("Changed  " + a.results.files_changed);
  else if (a.results.files_changed === null && a.git_error) lines.push("Changed  unknown (" + a.git_error + ")");
  const symbols = symbolSummary(a.status, full);
  if (symbols) lines.push("Symbols  " + symbols);
  if (a.files.length) lines.push("Holds  " + (full ? a.files.join(", ") : fileList(a.files, width - 11)));
  const last = a.results.last_pr;
  const event = ["opened", "updated", "merged"].includes(last?.action) && prUrl(last.url);
  const prs = unique(list(a.results.prs).filter(prUrl)).filter((url) => !event || url !== last.url);
  if (full) {
    if (prs.length) lines.push("PRs  " + prs.join(", "));
    if (event) lines.push("PR " + last.action + " " + last.url);
  } else {
    if (event && last.action !== "merged") prs.unshift(last.url);
    const refs = prs.filter(url => openPRs.has(url)).slice(0, 2).map(url => {
      const [, , repo, number] = url.match(pull);
      return (repo === a.repo ? "" : repo) + "#" + number;
    });
    if (refs.length) lines.push("PRs  " + refs.join(", "));
  }
  const quota = quotaLine(a.quota, now);
  if (quota) lines.push("Quota  " + quota);
  const tests = a.results.tests;
  const command = commandPreview(tests?.command);
  if ((command || typeof tests?.ok === "boolean") && (full || !tests.at || now - date(tests.at) <= 86400_000)) {
    lines.push(["Tests " + (tests.ok === true ? "passed" : tests.ok === false ? "failed" : "result unknown"),
      command, date(tests.at) && age(date(tests.at), now)].filter(Boolean).join(" · "));
  }
  return lines.map((line, i) => {
    const row = (i ? "    " : "  ") + line;
    return full ? row : fit(row, width);
  }).join("\n");
}

export function renderAgents(rows, now = Date.now(), { full = false, width = columns() || 100, openPRs = new Set() } = {}) {
  const result = groups(rows, false).map((agents) => [full ? heading(agents, now) : fit(heading(agents, now), width),
    ...agents.map((agent) => renderAgent(agent, now, { full, width, openPRs }))].join("\n")).join("\n\n") || "No agents are active right now.";
  return [...rows.values()].some((item) => !item.status && item.files.length)
    ? result + "\n\nFile claims remain until released or expired. Use `memro release <file>` to free a stale claim." : result;
}

// Hooks publish the same overlap to both sessions. Group reciprocal reports
// by pair and keep distinct file ranges, including ones reported by one side.
export function renderConflicts(rows) {
  // Local status history can retain the last conflict after a terminal
  // closes. A missing peer alone is not evidence that its session ended.
  const ended = new Set();
  for (const [session, item] of rows) {
    const state = text(item.status?.status?.state) || text(item.status?.reason).match(legacyStates)?.[1];
    if (["finished", "stopped", "crashed"].includes(state?.toLowerCase())) ended.add(text(session));
  }
  const pairs = new Map();
  for (const [session, item] of rows) {
    const reports = item.status?.status?.conflicts;
    const source = text(session);
    if (!source || ended.has(source) || !Array.isArray(reports)) continue;
    for (const report of reports) {
      const peer = text(report?.with);
      if (!peer || peer === source || ended.has(peer) || !Array.isArray(report.files)) continue;
      const names = [source, peer].sort();
      const key = JSON.stringify(names);
      for (const file of report.files) {
        const name = text(file?.path);
        if (!name) continue;
        const lines = text(file.lines);
        if (!pairs.has(key)) pairs.set(key, { names, files: new Set() });
        pairs.get(key).files.add(lines ? name + ":" + lines : name);
      }
    }
  }
  if (!pairs.size) return "No predicted conflicts.";
  return [...pairs.values()].map(({ names, files }) =>
    names.join(" ↔ ") + "\n  " + [...files].sort().join("\n  ")
  ).sort().join("\n");
}

/** One read-only queue snapshot, with the same ordering as task queue. */
export function renderQueue(queue) {
  const refs = numbers => numbers.map(n => "#" + n).join(", ");
  const label = value => text(value).slice(0, 120);
  const lines = [
    `PR queue · ${label(queue.repo)} → ${label(queue.target)} @ ${label(queue.targetTip).slice(0, 10)}`,
    "Proposed test order · approval and required checks are separate",
  ];
  if (!queue.order.length && !queue.review.length) lines.push("No open pull requests.");
  for (const [index, row] of queue.order.entries()) {
    const why = [];
    if (row.after.length) why.push("after " + refs(row.after));
    if (row.contractsBefore.length) why.push("contract used by " + refs(row.contractsBefore));
    if (row.usesContractsFrom.length) why.push("uses contracts from " + refs(row.usesContractsFrom));
    if (row.overlaps.length) why.push("shares files with " + refs(row.overlaps));
    if (!why.length) why.push("oldest eligible change");
    if (!row.filesComplete) why.push("partial file list");
    lines.push(`${index + 1}. #${row.number}${row.draft ? " (draft)" : ""} · ${label(row.branch)} → ${label(row.base)} · ${why.join(" · ")}`);
  }
  if (queue.review.length) lines.push("", "Needs review");
  for (const row of queue.review) {
    const after = row.after.length ? " · waiting for " + refs(row.after) : "";
    lines.push(`#${row.number} · ${row.reasons.map(label).join(" · ")}${after}`);
  }
  lines.push("Live file and contract reports · " + label(queue.liveSignals));
  return lines.join("\n");
}
