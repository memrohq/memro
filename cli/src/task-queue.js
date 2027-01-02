// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// ADR 0054. This command plans integration. It never grants approval or publishes.
import { cliCommand } from "./workspace.js";
import { spawnSync } from "./child.js";
import { pinnedImage } from "./queue-verify.js";
import { createHash } from "node:crypto";

const list = value => Array.isArray(value) ? value : [];
const usage = (cmd = cliCommand()) => `Usage: ${cmd} task queue --repo owner/repo [--target main] [--task-repo <id>] [--check | --replay <new-dir> [--after-merge <PR>] [--verify-image sha256:<id>]]`;

// GitHub can report the base as it was at the last PR event. Look up the
// target ref separately so a rehearsal cannot silently use yesterday's tip.
function currentTarget(repo, target) {
  const ref = target.split("/").map(encodeURIComponent).join("/");
  const res = spawnSync("gh", ["api", "--hostname", "github.com",
    "repos/" + repo + "/git/ref/heads/" + ref, "--jq", ".object.sha"],
    { encoding: "utf8", timeout: 30000 });
  const tip = res.stdout?.trim();
  if (res.status !== 0 || !/^[a-f0-9]{40}$/.test(tip)) throw new Error("Could not verify the current target branch on GitHub.");
  return tip;
}

function openPRs(repo, target, afterMerge) {
  const fields = "number,baseRefName,baseRefOid,headRefName,headRefOid,isCrossRepository,isDraft,createdAt,changedFiles,files";
  const res = spawnSync("gh", ["pr", "list", "--repo", "github.com/" + repo, "--state", "open",
    "--limit", "501", "--json", fields], { encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
  if (res.status !== 0) throw new Error("Could not list pull requests. Check gh auth status and repository access.");
  const rows = JSON.parse(res.stdout);
  if (rows.length > 500) throw new Error("More than 500 open pull requests. Cannot order a partial stack.");
  let merged;
  if (afterMerge) {
    const info = spawnSync("gh", ["pr", "view", String(afterMerge), "--repo", "github.com/" + repo,
      "--json", "number,state,baseRefName,headRefName,headRefOid,isCrossRepository,mergeCommit"],
      { encoding: "utf8", timeout: 30000 });
    if (info.status !== 0) throw new Error("Cannot verify the merged PR on GitHub.");
    merged = JSON.parse(info.stdout);
  }
  return { prs: rows, targetTip: currentTarget(repo, target), merged };
}

export async function taskQueue(args, { api, key, cwd, fetchImpl, readPRs = openPRs, call }) {
  const flags = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!["--repo", "--target", "--task-repo", "--check", "--replay", "--verify-image", "--after-merge"].includes(flag) || flags.has(flag)) throw new Error(usage());
    const value = flag === "--check" ? true : args[++i];
    if (!value || String(value).startsWith("-")) throw new Error(usage());
    flags.set(flag, value);
  }
  if (flags.has("--check") && flags.has("--replay")) throw new Error(usage());
  const after = flags.get("--after-merge");
  if (after && (!flags.has("--replay") || !/^[1-9]\d*$/.test(after) || !Number.isSafeInteger(Number(after)))) throw new Error(usage());
  const image = flags.get("--verify-image");
  if (image && (!flags.has("--replay") || !pinnedImage(image))) throw new Error(usage());
  const repo = (flags.get("--repo") || "").toLowerCase();
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || /^\.+$/.test(repo.split("/")[1])) throw new Error(usage());
  // Same canonical host/path as repoIdentity, independent of the caller's checkout.
  const repoID = createHash("sha256").update("github.com/" + repo.replace(/\.git$/, "")).digest("hex");
  const taskRepo = flags.get("--task-repo") || repoID;
  const target = flags.get("--target") || "main";
  if (target.split("/").some(part => !part || part === "." || part === "..") ||
      spawnSync("git", ["check-ref-format", "refs/heads/" + target]).status !== 0) throw new Error(usage());
  const tasks = await call("?repo=" + encodeURIComponent(taskRepo));
  if (!Array.isArray(tasks?.tasks)) throw new Error("Missing task inventory.");
  const { prs, targetTip, merged } = await readPRs(repo, target, after ? Number(after) : undefined);
  let landed;
  if (after) {
    if (merged?.number !== Number(after) || merged.state !== "MERGED" || merged.isCrossRepository !== false ||
        merged.baseRefName !== target || !merged.headRefName || merged.headRefName === target ||
        ![targetTip, merged.headRefOid, merged.mergeCommit?.oid].every(id => typeof id === "string" && /^[a-f0-9]{40}$/.test(id))) {
      throw new Error("Expected a merged PR from this repository into the selected target.");
    }
    landed = { number: merged.number, branch: merged.headRefName, head: merged.headRefOid, commit: merged.mergeCommit.oid };
  }
  // The active endpoint may include other repositories in a legacy team.
  // Only use claims with a matching canonical identity.
  const live = await fetchImpl(api + "/coordination/active?repo_id=" + repoID, {
    headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(5000),
  }).then(res => res.ok ? res.json() : null).catch(() => null);
  const queue = orderPRs({ repo, target, targetTip, landed, prs, tasks: tasks.tasks.filter(t => t.repo === taskRepo),
    leases: [...list(live?.leases), ...list(live?.claims)].filter(l => l.repo_id === repoID) });
  queue.liveSignals = live && (Array.isArray(live.leases) || Array.isArray(live.claims))
    ? "visible reports only" : "unavailable";
  if (flags.has("--check") || flags.has("--replay")) {
    const { rehearse } = await import("./queue-check.js");
    rehearse(cwd, queue, flags.get("--replay"), { image });
  }
  return queue;
}

function addSignals(nodes, leases, repo) {
  const sessions = new Map();
  const branches = new Map();
  for (const n of nodes.values()) {
    if (n.pr.isCrossRepository) continue;
    const name = n.pr.headRefName;
    branches.set(name, branches.has(name) ? null : n);
  }
  for (const l of leases) {
    if (!l.resource?.startsWith("agents/")) continue;
    const s = l.status;
    const n = branches.get(s?.branch);
    if (!s || !n || ["finished", "stopped", "crashed"].includes(s.state)) continue;
    const session = l.resource.slice(7);
    sessions.set(session, sessions.has(session) && sessions.get(session) !== n ? null : n);
    for (const d of list(s.changed_symbols)) {
      if (!d?.name || !d.file || !(d.contract_changed || d.previous_name || d.previous_file || d.removed)) continue;
      n.defines.add(JSON.stringify([d.previous_file || d.file, d.previous_name || d.name]));
    }
    for (const u of list(s.used_symbols)) {
      if (u?.name && u.file) n.uses.add(JSON.stringify([u.file, u.name]));
    }
  }
  const prefix = repo.split("/")[1] + "/";
  for (const l of leases) {
    const n = sessions.get(l.holder_session || l.session_id);
    if (!n || !l.resource?.startsWith(prefix)) continue;
    n.paths.add(l.resource.slice(prefix.length));
  }
}

// All hard edges come from PR bases or explicit dependencies. Symbols and
// files affect test order only among ready candidates, so they cannot deadlock.
export function orderPRs({ repo, target, targetTip, landed, prs, tasks, leases = [] }) {
  const ordered = [...prs].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number);
  const nodes = new Map(ordered.map(pr => [pr.number, {
    pr, after: new Set(), issues: new Set(), defines: new Set(), uses: new Set(),
    paths: new Set(list(pr.files).map(f => f.path)), callersOf: new Set(),
  }]));
  const byTask = new Map(tasks.map(t => [t.id, t]));
  const linked = t => {
    const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/i.exec(t?.result?.pr_url || "");
    return match && match[1].toLowerCase() === repo ? nodes.get(Number(match[2])) : undefined;
  };
  for (const n of nodes.values()) {
    const p = n.pr;
    if (p.baseRefName === target) continue;
    const parents = ordered.filter(other => !other.isCrossRepository && other.headRefName === p.baseRefName);
    if (landed && p.baseRefName === landed.branch) {
      if (parents.length || p.baseRefOid !== landed.head) n.issues.add("Merged parent branch moved or was reused");
      else n.retargetFrom = p.baseRefName;
      continue;
    }
    if (parents.length !== 1) n.issues.add("Unresolved base " + p.baseRefName);
    else if (p.baseRefOid !== parents[0].headRefOid) n.issues.add("Stack base moved. Refresh the queue.");
    else n.after.add(parents[0].number);
  }
  for (const t of tasks) {
    const n = linked(t);
    if (!n || ["completed", "cancelled"].includes(t.state)) continue;
    if (["blocked", "failed", "needs_attention", "changes_requested"].includes(t.state)) {
      n.issues.add("Task " + t.id + " is " + t.state);
    }
    for (const file of list(t.paths)) n.paths.add(file);
    for (const id of list(t.after)) {
      const dep = byTask.get(id);
      if (dep?.state === "completed") continue;
      const ref = /^pr:(.+)#(\d+)$/.exec(id);
      const localPR = ref && [repo, repo.split("/")[1]].includes(ref[1].toLowerCase());
      if (localPR && landed && Number(ref[2]) === landed.number) continue;
      const parent = localPR ? nodes.get(Number(ref[2])) : linked(dep);
      if (!parent || ["cancelled", "failed", "blocked"].includes(dep?.state)) n.issues.add("Check dependency " + id);
      else if (parent !== n || id === t.id || ref) n.after.add(parent.pr.number);
    }
  }
  const now = Date.now();
  addSignals(nodes, leases.filter(l => !l.released_at && !(Date.parse(l.expires_at) <= now)), repo);
  const definitions = new Map();
  for (const n of nodes.values()) for (const symbol of n.defines) {
    if (!definitions.has(symbol)) definitions.set(symbol, new Set());
    definitions.get(symbol).add(n);
  }
  for (const n of nodes.values()) for (const symbol of n.uses) {
    for (const d of definitions.get(symbol) || []) if (d !== n) n.callersOf.add(d.pr.number);
  }
  const pending = new Map(nodes), done = new Set(), lastFile = new Map();
  const order = [];
  while (pending.size) {
    const ready = [...pending.values()].filter(n => !n.issues.size && [...n.after].every(id => done.has(id)));
    if (!ready.length) break;
    const candidates = new Set(ready.map(n => n.pr.number));
    // Prefer contract changes over their consumers, then keep overlapping
    // files together. Break ties by PR age and number, including soft cycles.
    const independent = ready.filter(n => ![...n.callersOf].some(id => candidates.has(id)));
    const pool = independent.length ? independent : ready;
    const n = pool.find(n => [...n.paths].some(file => lastFile.has(file))) || pool[0];
    const p = n.pr;
    const overlaps = new Set();
    for (const file of n.paths) {
      if (lastFile.has(file)) overlaps.add(lastFile.get(file));
      lastFile.set(file, p.number);
    }
    const contractsBefore = ready.filter(peer => peer.callersOf.has(p.number)).map(peer => peer.pr.number);
    order.push({ number: p.number, branch: p.headRefName, contractsBefore,
      ...(n.retargetFrom ? { base: target, retargetFrom: n.retargetFrom } : { base: p.baseRefName }), head: p.headRefOid, baseTip: p.baseRefOid,
      draft: p.isDraft, after: [...n.after], overlaps: [...overlaps], usesContractsFrom: [...n.callersOf],
      filesComplete: Array.isArray(p.files) && p.files.length === p.changedFiles });
    pending.delete(p.number);
    done.add(p.number);
  }
  const review = [...pending.values()].map(n => ({
    number: n.pr.number, reasons: n.issues.size ? [...n.issues] : ["Dependency cycle or unresolved predecessor"],
    after: [...n.after].filter(id => !done.has(id)),
  }));
  return { repo, target, ...(landed && { landed }), ...(targetTip && { targetTip }), advisory: true, order, review };
}
