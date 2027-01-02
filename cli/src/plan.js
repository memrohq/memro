// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import crypto from "node:crypto";
import { execFile, execFileSync } from "./child.js";
import { memroHome } from "./home.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_PATHS = 100;
const TAG = "memro-plan:";

function cleanPath(value) {
  return String(value || "").trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^(\.\/)+/, "").replace(/\/$/, "");
}

/** Resolve plan paths to repo-relative paths, rejecting paths outside the repo. */
export function normalizePlanPaths(paths, cwd = process.cwd()) {
  const root = path.resolve(cwd);
  // Only planRoots parses CLI delimiters. Resolved file names can contain commas.
  return [...new Set((Array.isArray(paths) ? paths : [paths])
    .map((value) => {
      let file = String(value || "").trim();
      if (!file) return "";
      if (path.isAbsolute(file)) {
        const relative = path.relative(root, path.resolve(file));
        // ".." is a parent folder; "..cache" is a file name. The repo itself is ".", all of it.
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return "";
        file = relative || ".";
      }
      file = cleanPath(file);
      if (!file || file === ".." || file.startsWith("../") || file.includes("/../")) return "";
      return file;
    })
    .filter(Boolean))].slice(0, MAX_PATHS);
}

/** Group explicit paths by their nearest checkout, even inside a Git workspace.
 * A plan started inside a repo must stay within that repo or its children. */
export function planRoots(paths, cwd = process.cwd()) {
  const roots = new Map();
  const workspace = gitRoot(path.resolve(cwd));
  const boundary = workspace && fs.realpathSync(workspace);
  const args = Array.isArray(paths) ? paths : [paths];
  for (const arg of args) {
    let input = String(arg || "").trim().replace(/\\/g, "/");
    // A comma in the workspace name is part of an absolute path, not a separator.
    const prefix = workspace && workspace.replace(/\\/g, "/") + "/";
    while (input) {
      const end = input.indexOf(",", prefix && input.startsWith(prefix) ? prefix.length : 0);
      const value = (end < 0 ? input : input.slice(0, end)).trim();
      input = end < 0 ? "" : input.slice(end + 1).trimStart();
      if (!value) continue;
      const requested = path.resolve(cwd, value);
      // Resolve aliases even above Git checkouts. Stop at dangling links so
      // realpath rejects them instead of treating them as ordinary new files.
      let existing = requested;
      while (path.dirname(existing) !== existing && !fs.lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
      const real = fs.realpathSync(existing);
      if (boundary && !inside(boundary, real)) throw new Error(`${value} is outside the current Git workspace.`);
      const file = path.resolve(real, path.relative(existing, requested));
      const root = gitRoot(file);
      if (!root) throw new Error(`${value} isn't inside a Git repo, so Memro can't tell which repo the plan is for.`);
      if (!roots.has(root)) roots.set(root, []);
      roots.get(root).push(file);
    }
  }
  return roots;
}

export function pathsOverlap(a, b) {
  const left = cleanPath(a);
  const right = cleanPath(b);
  return Boolean(left && right && (left === right || left === "." || right === "." || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)));
}

export function encodePlan({ paths, branch, checkout, inferred = false }) {
  // inferred: Memro read the paths from the task, the agent didn't declare them (ADR 0047).
  return TAG + JSON.stringify({ paths: normalizePlanPaths(paths), branch: branch || "", checkout: checkout || "", ...(inferred ? { inferred: true } : {}) });
}

export function decodePlan(intent = "") {
  const text = typeof intent === "string" ? intent : "";
  const index = text.indexOf(TAG);
  if (index < 0) return null;
  try {
    const data = JSON.parse(text.slice(index + TAG.length));
    return { ...data, paths: normalizePlanPaths(data.paths || []) };
  } catch { return null; }
}

const sessionOf = (claim) => claim?.session_id || claim?.session || "";
const resourceOf = (claim) => claim?.resource || "";
const reasonOf = (claim) => claim?.reason || claim?.intent || "";

/** Compare a task plan with live plans and current file claims in the same repo. */
export function planOverlaps(options) {
  return planAdvice(options).overlaps;
}

export function planAdvice({ paths, branch, claims = [], session = "", caller = "", repo = "", repoID = "" }) {
  const mine = normalizePlanPaths(paths);
  const found = new Map();
  const peers = [];
  const ended = new Set();
  const now = Date.now();
  for (const claim of claims) {
    const other = sessionOf(claim);
    if (!other || other === session || other === caller || claim.released_at || Date.parse(claim.expires_at) <= now) continue;
    // Ended status cards remain in the local board's history. Ignore the
    // card itself, preserving any separate, still-live file leases.
    if (resourceOf(claim).startsWith("agents/") && ["finished", "stopped", "crashed"].includes(claim.status?.state)) {
      ended.add(other);
      continue;
    }
    const resource = resourceOf(claim).replace(/\\/g, "/");
    const plan = decodePlan(reasonOf(claim));
    if (plan && repoID && !resource.startsWith(`plans/${repoID}/`)) continue;
    const claimRepo = claim.repo_id || claim.status?.repo_id;
    if (!plan && repoID && claimRepo && claimRepo !== repoID) continue;
    // An agent's status carries what it has actually changed (repo/path names):
    // planned files are compared with real changes too, not only with plans.
    const changed = resource.startsWith("agents/") && Array.isArray(claim.status?.changed_files)
      ? claim.status.changed_files.filter(f => f?.committed !== true).map((f) => String(f?.path || "")).filter((p) => repo && p.startsWith(`${repo}/`)).map((p) => p.slice(repo.length + 1))
      : [];
    const candidates = plan
      ? plan.paths
      : changed.length ? changed
        : (repo && resource.startsWith(`${repo}/`) ? [resource.slice(repo.length + 1)] : []);
    const overlaps = mine.filter((a) => candidates.some((b) => pathsOverlap(a, b))).map((a) => {
      const b = candidates.find((x) => pathsOverlap(a, x));
      return { planned: a, with_path: b };
    });
    if (repoID && (!claimRepo || claimRepo === repoID) && !overlaps.length) {
      if (plan) peers.push({ session: other, branch: plan.branch, paths: candidates });
      else if (changed.length && claimRepo === repoID) peers.push({ session: other, title: claim.status.task, paths: changed });
    }
    if (overlaps.length) {
      const row = found.get(other) || { session: other, branch: "", plan: false, changed: false, overlaps: [] };
      // A plan and a live edit can arrive in either order for the same session.
      // Prefer the live branch when it is known.
      const branch = plan?.branch || claim.status?.branch;
      if (branch && (changed.length > 0 || !row.branch)) row.branch = branch;
      row.plan ||= Boolean(plan);
      row.changed ||= changed.length > 0;
      row.overlaps.push(...overlaps);
      found.set(other, row);
    }
  }
  const overlaps = [...found.values()].map((row) => ({ ...row, overlaps: [...new Map(row.overlaps.map((x) => [`${x.planned}\0${x.with_path}`, x])).values()] }));
  const check = contractCheck({ paths: mine, session, branch,
    peers: peers.filter(p => !found.has(p.session) && !ended.has(p.session)) });
  return { overlaps, check };
}

// Session IDs, branches and paths come from other agents' claims: keep them to one plain line.
const oneLine = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 200);
const SESSION = /^[\w.@-]+(?::[\w.@-]+)*$/;

// A shared word alone is weak evidence. Require both a named artifact and
// complementary operations. These are suggestions, never duplicate-work hits.
const downloadJourney = [/^(export|exported|exporter|exporting|contents|generate|generated)$/, /^(download|downloaded|downloader|filename|filenames)$/, "verify the filename and contents of the same download"];
const journeys = [
  downloadJourney,
  [/^(serialize|serializer|encode|encoder)$/, /^(deserialize|deserializer|decode|decoder)$/, "round-trip the same record through both changes"],
  [/^(save|write|persist)$/, /^(load|read|restore)$/, "read back the same record after saving it"],
];
const generic = new Set("test tests spec unit integration check verify ensure keep preserve file files name title data model service handler controller helper utils index main client server frontend backend browser python node javascript typescript json html with from into when this that should user".split(" "));

// Keep signals from separate files apart. A plan touching invoice_export.py
// and avatar.css says nothing about avatar downloads.
function signals(title, paths) {
  const result = new Map();
  for (const file of paths) {
    const name = path.posix.basename(file).replace(/\.[^.]+$/, "");
    const words = (title + " " + name).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z]+/g) || [];
    const artifacts = words.filter(w => w.length >= 4 && w.length <= 40 && !generic.has(w)
      && !journeys.some(([a, b]) => a.test(w) || b.test(w)));
    for (const [a, b, check] of journeys) {
      // A pair needs both sides of this operation (bit 1 and bit 2).
      const roles = (words.some(w => a.test(w)) ? 1 : 0) | (words.some(w => b.test(w)) ? 2 : 0);
      if (!roles) continue;
      for (const word of artifacts) {
        const key = check + "\0" + word;
        result.set(key, { word, check, roles: (result.get(key)?.roles || 0) | roles });
      }
    }
  }
  return result;
}

// The live edit hook sees individual leases, not a whole plan. Only use
// the export/download pair with one named artifact per file. No titles,
// intents, source text or paths from other sessions enter the hint.
function downloadSignal(file) {
  if (typeof file !== "string" || !/^[a-zA-Z._-]{1,128}\.[a-zA-Z0-9]+$/.test(path.posix.basename(file))) return;
  const found = [...signals("", [file]).values()].filter(s => s.check === downloadJourney[2]);
  if (found.length === 1 && found[0].roles !== 3) return found[0];
}

export function liveDownloadCheck(claims, session, { repo, files, repoID }, now = Date.now()) {
  if (!validSession(session) || !repo || files.length !== 1 || !Array.isArray(claims) || claims.length > 500) return "";
  if (typeof files[0] !== "string") return "";
  const edited = files[0].replace(/\\/g, "/");
  const mine = downloadSignal(edited);
  if (!mine) return "";
  let owner = session, paired = false;
  for (const row of claims) {
    const peer = row?.session_id;
    if (!validSession(peer) || peer === session || row.agent !== "local" || !row.lease_id || row.released_at || !(Date.parse(row.expires_at) > now) ||
        (row.repo_id || "") !== repoID || typeof row.resource !== "string") continue;
    const resource = row.resource.replace(/\\/g, "/");
    if (!resource.startsWith(repo + "/")) continue;
    const file = resource.slice(repo.length + 1);
    if (pathsOverlap(edited, file)) continue;
    const other = downloadSignal(file);
    if (other?.word !== mine.word) continue;
    if (peer < owner) owner = peer;
    if (other.roles !== mine.roles) paired = true;
  }
  return paired ? `Memro: related ${mine.word} work. One shared contract check (suggested owner ${owner}): ${mine.check}.` : "";
}

const validSession = s => typeof s === "string" && s.length <= 80 && SESSION.test(s);
function participant(session, branch) {
  if (!session.startsWith("plan:")) return session;
  return branch ? `the agent on ${oneLine(branch)}` : `the agent for ${session}`;
}

export function contractCheck({ paths, title = "", session, branch, peers }) {
  if (!paths.length || !peers.length) return "";
  const mine = signals(title, paths);
  if (!mine.size) return "";
  const keys = [...mine.keys()].sort();
  const others = peers.filter(p => validSession(p.session) && p.session !== session && p.paths.length);
  others.sort((a, b) => a.session < b.session ? -1 : a.session > b.session ? 1 : 0);
  for (const peer of others) {
    const other = signals(peer.title || "", peer.paths);
    const match = keys.find(key => other.has(key) && (mine.get(key).roles | other.get(key).roles) === 3);
    if (!match || paths.some(p => peer.paths.some(q => pathsOverlap(p, q)))) continue;
    const { word, check } = mine.get(match);
    const who = participant(peer.session, peer.branch);
    const owner = validSession(session) && session < peer.session ? participant(session, branch) : who;
    return `Memro: related ${word} work with ${who}. Agree on one shared contract check (suggested owner ${owner}): ${check}.`;
  }
  return "";
}

// Include our own leases here. Both agents should see the same order, even
// though each omits its own plan from the list of competing sessions.
export function planFileOrder(overlaps, claims, repo, repoID) {
  if (!repo || !overlaps.length) return [];
  const files = new Set(overlaps.flatMap(row => row.overlaps.map(pair => pair.planned)));
  const holders = new Map();
  const now = Date.now();
  for (const claim of claims) {
    const resource = resourceOf(claim).replace(/\\/g, "/");
    if (!resource.startsWith(repo + "/") || claim.released_at) continue;
    const file = resource.slice(repo.length + 1);
    const scope = claim.repo_id || claim.status?.repo_id;
    if (!files.has(file) || (repoID && scope && scope !== repoID)) continue;
    const expires = Date.parse(claim.expires_at);
    if (expires <= now) continue;
    const who = sessionOf(claim);
    // A synced presence row without an expiry can contradict a local hold.
    // Keep that warning, but never break a tie using arrival order.
    const exclusive = !claim.mode || claim.mode === "exclusive";
    const known = expires > now && exclusive && typeof who === "string" && SESSION.test(who)
      && who.length <= 80 && !who.startsWith("plan:");
    if (!known || (holders.has(file) && holders.get(file) !== who)) holders.set(file, null);
    else holders.set(file, who);
  }
  const byHolder = new Map();
  for (const [file, who] of holders) {
    if (!who) continue;
    if (!byHolder.has(who)) byHolder.set(who, []);
    byHolder.get(who).push(oneLine(file));
  }
  return [...byHolder].map(([who, paths]) => `Memro: ${who} holds ${paths.join(", ")} and should go first.`);
}

export function planPrompt({ claims = [], paths = [], session = "", repo = "", repoID = "", inferred = false, showHint = () => true }) {
  const { overlaps, check } = planAdvice({ paths, claims, session, repo, repoID });
  // Recorded for the agent from its task: it doesn't have to run anything (ADR 0047).
  // With no paths named it hears nothing: its edits are claimed as it makes them (#492).
  const notes = [];
  if (inferred) {
    const hint = `If you'll work elsewhere, update it with \`${cliCommand()} plan <paths...>\`; files stay free to edit.`;
    const names = normalizePlanPaths(paths).join(", ");
    notes.push(showHint(hint) ? `Memro noted the paths this task names as your plan, so other agents see them: ${names}. ${hint}`
      : `Memro plan: ${names}`);
  }
  for (const row of overlaps) {
    const details = row.overlaps.map((x) => x.planned === x.with_path
      ? oneLine(x.planned) : `${oneLine(x.planned)} overlaps ${oneLine(x.with_path)}`).join(", ");
    const who = oneLine(row.session), branch = oneLine(row.branch);
    const reply = SESSION.test(who) && who.length <= 80 && !who.startsWith("plan:") ? ` Coordinate with \`${cliCommand()} send ${who} "<message>"\`.` : "";
    const what = row.plan && row.changed ? "has overlapping plans and active edits"
      : row.changed ? "is already changing overlapping files"
      : row.plan ? "is planning overlapping files" : "has an overlapping claim";
    notes.push(`Memro: ${who}${branch ? ` on ${branch}` : ""} ${what}: ${details}.${reply}`);
  }
  const order = planFileOrder(overlaps, claims, repo, repoID);
  if (overlaps.length && !order.length) notes[notes.length - 1] += " Work on another part first.";
  notes.push(...order);
  if (check) notes.push(check);
  return notes.join("\n");
}

/** Pull explicit repo paths from a task prompt for an immediate first-pass check. */
export async function pathsMentionedInPrompt(prompt, cwd = process.cwd()) {
  // Keep the edit clause in "Fix a.dart (see b.go for context)".
  const candidates = String(prompt || "").split(/[;\n()]|\.\s+|,?\s+(?=(?:and )?(?:edit|fix|change|update)\s)|,\s+(?=for context)|\band (?=(?:see|read|use) )/i)
    .filter((part) => !/\b(?:for context|as context|context only|for reference|context:)/i.test(part))
    .flatMap((part) => part.match(/(?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)+|\b[\w.-]+\.(?:dart|js|jsx|ts|tsx|go|py|rs|md|yml|yaml|json|toml|sql|css|html)\b/g) || [])
    .map((file) => file.replace(/\.+$/, ""));
  if (!candidates.length) return [];
  const top = gitRoot(path.resolve(cwd));
  const root = top || path.resolve(cwd);
  const branches = top ? await branchNames(top) : new Set();
  const files = normalizePlanPaths(candidates, root).filter((file) => !branches.has(file))
    .map((file) => fs.existsSync(path.resolve(cwd, file)) ? path.resolve(cwd, file) : path.resolve(root, file))
    .filter((file) => fs.existsSync(file));
  return normalizePlanPaths(files, root);
}

async function branchNames(root) {
  const branches = new Set();
  try {
    const refs = await new Promise((resolve) => execFile("git", ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"],
      { cwd: root, encoding: "utf8", timeout: 500, killSignal: "SIGTERM", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      (_error, stdout) => resolve(String(stdout || ""))));
    for (const ref of refs.trim().split(/\r?\n/)) {
      branches.add(ref.replace(/^refs\/(heads|remotes)\//, ""));
      if (ref.startsWith("refs/remotes/")) branches.add(ref.replace(/^refs\/remotes\/[^/]+\//, ""));
    }
  } catch { /* outside Git, existing paths still count */ }
  return branches;
}

// A prompt may originate above several checkouts or inside a subdirectory.
// Never publish scratch paths or follow a workspace symlink out of the tree.
export async function promptPlans(prompt, cwd = process.cwd()) {
  const paths = await pathsMentionedInPrompt(prompt, cwd);
  if (!paths.length) return [];
  const root = gitRoot(path.resolve(cwd));
  const base = root || path.resolve(cwd);
  let realBase;
  try { realBase = fs.realpathSync(base); } catch { return []; }
  const groups = new Map();
  for (const file of paths) {
    if (file.split("/").includes(".git")) continue;
    const absolute = path.resolve(base, file);
    try {
      if (!inside(realBase, fs.realpathSync(absolute))) continue;
    } catch { continue; }
    const top = gitRoot(absolute);
    if (!top || !inside(base, top)) continue;
    // Bound Git and network fan-out independently of prompt length.
    if (!groups.has(top) && groups.size >= 4) continue;
    if (!groups.has(top)) groups.set(top, []);
    groups.get(top).push(absolute);
  }
  const plans = await Promise.all([...groups].map(async ([top, files]) => {
    const branches = top === root ? new Set() : await branchNames(top);
    return { cwd: top, label: path.relative(base, top).replace(/\\/g, "/"),
      paths: normalizePlanPaths(files, top).filter((file) => !branches.has(file)) };
  }));
  return plans.filter((plan) => plan.paths.length);
}

function inside(base, file) {
  const relative = path.relative(base, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function gitRoot(dir) {
  while (!fs.existsSync(path.join(dir, ".git"))) {
    if (path.dirname(dir) === dir) return "";
    dir = path.dirname(dir);
  }
  return dir;
}

const promptFile = (session, home = memroHome()) => path.join(home, ".memro", "hooks", `plan-prompt-${session.replace(/[^\w-]/g, "_")}.json`);

/** Return true once per task, so later turns do not repeat the declaration request. */
export function firstPlanPrompt(session, task, { home = memroHome(), write = true } = {}) {
  if (!session || !task) return false;
  const file = promptFile(session, home);
  const key = crypto.createHash("sha256").update(String(task).trim()).digest("hex").slice(0, 20);
  let previous = "";
  try { previous = JSON.parse(fs.readFileSync(file, "utf8")).task; } catch { /* first prompt */ }
  if (previous === key) return false;
  if (write) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ task: key, at: new Date().toISOString() }), { mode: 0o600 });
    } catch { /* a read-only checkout still gets the guidance once per invocation */ }
  }
  return true;
}

/** Stable per-worktree lease identity for `memro plan`; it contains no plan text. */
export function planLeaseIdentity(repoID, branch, checkout) {
  const key = crypto.createHash("sha256").update(`${repoID}\0${branch}\0${checkout}`).digest("hex").slice(0, 24);
  return { resource: `plans/${repoID}/${key}`, session: `plan:${key}` };
}

/** Stable remote identity, or a local git-common-dir identity for private repos. */
export function planRepoKey(repoID, cwd = process.cwd()) {
  if (repoID) return repoID;
  let common = "";
  try {
    let gitDir = path.join(cwd, ".git");
    if (fs.statSync(gitDir).isFile()) {
      const pointer = fs.readFileSync(gitDir, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1];
      if (pointer) {
        gitDir = path.resolve(cwd, pointer);
        const commonDir = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
        if (commonDir) gitDir = path.resolve(gitDir, commonDir);
      }
    }
    common = gitDir;
    const config = fs.readFileSync(path.join(gitDir, "config"), "utf8");
    const section = config.match(/^\s*\[remote "origin"\]([^[]*)/m)?.[1] || "";
    const remote = section.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim() || "";
    if (remote) {
      let host = "", repoPath = "";
      if (/^[^/]+@[^:]+:.+/.test(remote)) {
        const match = remote.match(/^[^@]+@([^:]+):(.+)$/);
        host = match?.[1] || "";
        repoPath = match?.[2] || "";
      } else {
        const parsed = new URL(remote);
        host = parsed.hostname;
        repoPath = parsed.pathname;
      }
      repoPath = repoPath.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
      if (host && repoPath && repoPath.split("/").length >= 2)
        return crypto.createHash("sha256").update(`${host.toLowerCase()}/${repoPath}`).digest("hex");
    }
  } catch { /* fall back for unusual Git config layouts */ }
  if (common) return `local-${crypto.createHash("sha256").update(common.toLowerCase()).digest("hex").slice(0, 20)}`;
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500 }).trim();
    let host = "", repoPath = "";
    if (/^[^/]+@[^:]+:.+/.test(remote)) {
      const match = remote.match(/^[^@]+@([^:]+):(.+)$/);
      host = match?.[1] || "";
      repoPath = match?.[2] || "";
    } else {
      const parsed = new URL(remote);
      host = parsed.hostname;
      repoPath = parsed.pathname;
    }
    repoPath = repoPath.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").toLowerCase();
    if (host && repoPath && repoPath.split("/").length >= 2) return crypto.createHash("sha256").update(`${host.toLowerCase()}/${repoPath}`).digest("hex");
  } catch { /* local-only repository */ }
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500 }).trim();
    return common ? `local-${crypto.createHash("sha256").update(common.toLowerCase()).digest("hex").slice(0, 20)}` : "local";
  } catch { return "local"; }
}
