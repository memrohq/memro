// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Advisory checks for Git state shared across worktrees. Existing permission
// decisions still win. No Git operation here writes refs, files or the index.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "./child.js";
import { debugFailure, endedSessions, gitCommandSegments, normalizedCheckout, statusAgent } from "./conflicts.js";
import { readState } from "./status.js";
import { memroHome } from "./home.js";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const tag = (dir) => normalizedCheckout(dir + "@" + os.hostname());
const unquote = (word) => word.replace(/^["']|["']$/g, "");
const clean = (s) => s.replace(/[\r\n\x00-\x1f]/g, "").slice(0, 600);
const line = (...parts) => parts.filter(Boolean).join("\n");
const guardDir = () => path.join(memroHome(), ".memro", "hooks", "git-guard");

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; }
}

function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function timedOut() {
  debugFailure("git-guard", "deadline exceeded");
  return "";
}

function probe(run, cwd, deadline, args) {
  const timeout = deadline - Date.now();
  if (timeout <= 0) {
    timedOut();
    return Promise.resolve(null);
  }
  return new Promise((resolve) => run("git", args, {
    cwd, encoding: "utf8", timeout, maxBuffer: 512 * 1024,
  }, (err, out) => {
    if (err?.killed || err?.code === "ETIMEDOUT") timedOut();
    resolve(err ? null : out.trimEnd());
  }));
}

function succeeded(input) {
  const result = input.tool_response ?? input.tool_result ?? input.output;
  const code = input.exit_code ?? input.exitCode ?? result?.exit_code ?? result?.exitCode
    ?? String(result?.output ?? result).match(/^Process exited with code (-?\d+)/m)?.[1];
  return !input.is_error && !input.error && !result?.is_error && !result?.isError && result?.success !== false
    && (code != null ? Number(code) === 0 : result != null && !result?.session_id);
}

// Keep the shared parser's command boundaries, prefixes, cd and -C semantics.
function commands(input, { command, gitDirectory, wipes }) {
  const args = input.tool_input || {};
  const dir = path.resolve(input.cwd || process.cwd(), args.workdir || args.cwd || args.directory || args.Cwd || input.workdir || "");
  const found = [];
  for (const part of gitCommandSegments(command.replace(/^\s*&\s+(?=git(?:\.exe)?\s)/i, ""), dir)) {
    const words = part.words.slice(part.gitIndex + 1).map(unquote);
    while (words[0]?.startsWith("-")) {
      if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(words.shift())) words.shift();
    }
    const op = words.shift();
    if (!op || words.includes("--dry-run") || (["push", "clean", "worktree"].includes(op) && words.includes("-n"))) continue;
    const wipe = wipes.test("git " + [op, ...words].join(" ")) && (
      (op === "reset" && words.includes("--hard")) ||
      (["checkout", "restore"].includes(op) && words.includes(".")) ||
      (op === "clean" && words.some((w) => /^-[^-]*f/.test(w)) && !words.some((w) => /^-[^-]*n/.test(w))));
    if (wipe || op === "push" || op === "stash" ||
        (op === "branch" && words.some((w) => ["-d", "-D", "--delete"].includes(w))) ||
        (op === "worktree" && ["remove", "prune"].includes(words[0]))) {
      found.push({ op, args: words, cwd: gitDirectory(part), wipe });
    }
  }
  return found;
}

// A pending push has to produce a new reflog entry before we claim it.
// Pre-only adapters reconcile on the next stash operation in any worktree.
// Store fingerprints instead of copying free-form messages into hook state.
async function stashWarning(ctx, args, state) {
  const { git, session, post, input, branch } = ctx;
  const action = !args[0] || args[0].startsWith("-") ? "push" : args[0];
  const pushing = ["push", "save"].includes(action);
  if ((!pushing && !["drop", "pop", "clear"].includes(action)) || (post && !pushing)) return "";
  const list = await git("reflog", "show", "--format=%H%x09%gs", "refs/stash");
  const entries = list ? list.split("\n").map((row) => {
    const [oid, message] = row.split("\t");
    return { oid, message, key: oid + "-" + hash(message || "") };
  }) : [];
  const pending = state.pending;
  if (pending && Date.now() - pending.at < 600_000 && (!post || succeeded(input))) {
    const end = pending.head ? entries.findIndex((e) => e.oid === pending.head) : entries.length;
    const matches = end > 0 ? entries.slice(0, end).filter((e) =>
      pending.message ? hash(e.message) === pending.message : e.message.startsWith("WIP on " + pending.branch + ":")) : [];
    if (matches.length === 1) (state.stashes ||= {})[matches[0].key] = pending.session;
  }
  delete state.pending;
  if (pushing && !post) {
    const index = args.findIndex((a) => a === "-m" || a === "--message");
    const message = index >= 0 ? args[index + 1] : args.find((a) => a.startsWith("--message="))?.slice(10)
      || (action === "save" ? args.slice(1).join(" ") : "");
    state.pending = { session, branch, at: Date.now(), head: entries[0]?.oid,
      message: message ? hash("On " + branch + ": " + message) : "" };
  }
  if (pushing) return "";
  const ref = args.slice(1).find((a) => !a.startsWith("-")) || "0";
  const pos = ref.match(/^(?:stash@\{(\d+)\}|(\d+))$/);
  if (!pos && action !== "clear") return "";
  const selected = action === "clear" ? entries : [entries[Number(pos[1] || pos[2])]];
  const owners = new Set(selected.filter(Boolean).map((e) => state.stashes?.[e.key] || "an unknown session"));
  owners.delete(session);
  return owners.size ? "git stash " + action + " targets work from " + [...owners].join(", ") +
    ". Positions move across worktrees. Verify git stash list --format='%gd %H %gs' and use git stash apply <verified-hash> to keep the entry." : "";
}

function pushTargets(args, branch) {
  const operands = [];
  for (let i = 0; i < args.length; i++) {
    if (["--repo", "--receive-pack", "--exec", "--push-option", "-o"].includes(args[i])) { i++; continue; }
    if (!args[i].startsWith("-")) operands.push(args[i]);
  }
  const remote = operands.shift() || "origin";
  const deleting = args.includes("--delete") || args.includes("-d");
  const force = args.includes("--force") || args.some((a) => /^-[^-]*f/.test(a));
  const lease = args.some((a) => /^--force-with-lease(?:=|$)/.test(a));
  return (operands.length ? operands : [branch]).map((ref) => {
    const dest = ref.replace(/^\+/, "").split(":").at(-1).replace(/^refs\/heads\//, "");
    return { remote, name: dest === "HEAD" ? branch : dest, deleting: deleting || ref.startsWith(":"),
      unsafe: !lease && (force || ref.startsWith("+")) };
  }).filter((t) => t.name && !t.name.startsWith("refs/") && !/[\s*]/.test(t.name));
}

function peerRows(claims, session) {
  const ended = endedSessions(claims);
  return claims.flatMap((claim) => {
    const row = statusAgent({ ...claim, session_id: claim.session_id || claim.holder_session });
    if (!row.session || row.session === session || ended.has(row.session)) return [];
    const resource = claim.resource || "";
    const text = claim.reason || claim.intent || "";
    const checkout = row.checkout || String(text).match(/\[([^\]]+@[^\]]+)\]/)?.[1] || "";
    const branch = row.branch || resource.match(/^(?:branches|branch)\/(.+)$/)?.[1];
    return [{ ...row, branch, checkout: normalizedCheckout(checkout) }];
  });
}

const pushResource = (repo, key) => "git-push/" + hash(repo + "/" + key);
const beforeOnly = new Set(["cursor", "gemini-cli", "opencode", "antigravity"]);

// With no post event, only an actual "update by push" reflog change can
// establish local ownership. Never record a mere attempt as a successful push.
async function trackPushes(ctx, targets, state) {
  const { session, input, post, git, tool } = ctx;
  const pushes = state.pushes ||= {};
  for (const target of targets) target.key = hash(target.remote + "\n" + target.name);
  if (post) {
    // The tool reported a result, so the reflog no longer has to settle it.
    if (state.tracking) for (const { key } of targets) delete state.tracking[key];
    const output = input.tool_response ?? input.tool_result ?? input.output ?? "";
    if (!succeeded(input) || /everything.up.to.date/i.test(JSON.stringify(output))) return;
    for (const { key, deleting } of targets) {
      if (deleting) continue;
      pushes[key] = { session, at: Date.now() };
      ctx.published.push(key);
    }
    return;
  }

  const pending = state.tracking ||= {};
  const preOnly = beforeOnly.has(tool);
  const refs = new Map();
  for (const target of targets) {
    const { key, remote, name, deleting } = target;
    if (!pending[key] && !(preOnly && !deleting)) continue;
    const ref = "refs/remotes/" + remote + "/" + name;
    if (!/[?*\[\\]/.test(ref)) refs.set(ref, target);
  }
  if (refs.size) {
    // Exact globs tolerate new (missing) destinations. [r] prevents Git from
    // appending /*. Only the latest entry inside the pending window matters.
    const log = await git("log", "-g", "--format=%gD%x09%H%x09%gs", "--since=10 minutes ago",
      ...Array.from(refs.keys(), (ref) => "--glob=" + ref.replace("refs/remotes/", "refs/[r]emotes/")), "--");
    if (log != null) {
      const tips = new Map();
      for (const row of log.split("\n")) {
        const at = row.indexOf("@{0}\t");
        if (at >= 0) tips.set(row.slice(0, at), row.slice(at + 5));
      }
      for (const [ref, { key, deleting }] of refs) {
        const tip = tips.get(ref) || "";
        const prev = pending[key];
        if (prev && hash(tip) !== prev.tip && tip.endsWith("\tupdate by push") && Date.now() - prev.at < 600_000) {
          pushes[key] = { session: prev.session, at: prev.at };
        }
        delete pending[key];
        if (preOnly && !deleting) pending[key] = { session, at: Date.now(), tip: hash(tip) };
      }
    }
  }
  for (const target of targets) {
    const previous = pushes[target.key];
    if (previous && previous.session !== session && Date.now() - previous.at < 86_400_000) target.owner = previous.session;
  }
}

async function peerWarnings(ctx, operation, state) {
  const { op, args, cwd, wipe } = operation;
  const { top, git, branch, active, repo, post, session } = ctx;
  const targets = op === "push" ? pushTargets(args, branch) : [];
  const warnings = [];
  if (targets.length) await trackPushes(ctx, targets, state);
  if (post || (op === "push" && !targets.some((t) => t.unsafe || t.deleting))) return warnings;
  if (op === "branch") for (const name of args.filter((a) => !a.startsWith("-"))) targets.push({ name, deleting: true });
  // A confirmed local push already supplies the warning, even offline.
  const known = op === "push" && targets.every((t) => t.owner || (!t.unsafe && !t.deleting));
  const board = known ? null : await active();
  const rows = peerRows(board?.claims || [], session);
  const here = tag(top);
  if (wipe) {
    const owner = rows.find((a) => a.checkout === here);
    if (owner) warnings.push(owner.session + " uses this checkout. Inspect git status and save your own files by path in a separate worktree before git " + op + ".");
    return warnings;
  }
  const needsTrees = op === "worktree" || rows.some((r) => r.checkout && !(repo && r.repo_id)
    && targets.some((t) => t.name === r.branch && (t.deleting || t.unsafe)));
  const trees = !needsTrees ? [] : (await git("worktree", "list", "--porcelain", "-z") || "").split("\0\0").filter(Boolean).map((entry) => ({
    dir: entry.split("\0")[0].slice("worktree ".length), stale: entry.includes("\0prunable"),
  }));
  if (op === "worktree") {
    const dest = args.slice(1).find((arg) => !arg.startsWith("-"));
    for (const tree of trees) {
      if (args[0] === "prune" ? !tree.stale : !dest ||
          (tag(path.resolve(cwd, dest)) !== tag(tree.dir) && path.basename(tree.dir) !== dest)) continue;
      const owner = rows.find((a) => a.checkout === tag(tree.dir));
      if (owner) warnings.push(owner.session + " uses " + tree.dir + ". Inspect git worktree list --porcelain and coordinate before " + args[0] + ".");
    }
    return warnings;
  }
  const sameRepo = (r) => repo && r.repo_id ? repo === r.repo_id
    : trees.some((tree) => tag(tree.dir) === r.checkout) || (!r.repo_id && !r.checkout);
  for (const { name, owner, unsafe, deleting, key } of targets) {
    const pushed = key && repo && board?.intents?.find((i) => i.resource === pushResource(repo, key) && i.session_id !== session);
    const other = rows.find((r) => r.branch === name && sameRepo(r))?.session || owner || pushed?.session_id;
    if (!other) continue;
    if (deleting) warnings.push(other + " holds or pushed " + name + ". Check git branch --merged and coordinate before deleting it.");
    else if (unsafe) warnings.push(other + " holds or pushed " + name + ". Review the remote tip and use git push --force-with-lease with the expected commit.");
  }
  return warnings;
}

async function inspect(input, opts) {
  const post = input.hook_event_name === "PostToolUse";
  const { deadline } = opts;
  const warnings = new Set();
  let board;
  const active = () => board ||= opts.active().catch(() => {
    debugFailure("git-guard", "active board unavailable");
    return {};
  });
  for (const operation of commands(input, opts)) {
    const { cwd, op, args } = operation;
    if (post && (input.result_unknown || !["stash", "push"].includes(op))) continue;
    if (Date.now() >= deadline) { timedOut(); break; }
    const git = (...args) => probe(opts.execFile ?? execFile, cwd, deadline, args);
    const [common, top, branch] = (await git("rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel", "--abbrev-ref", "HEAD") || "").split("\n");
    if (Date.now() >= deadline) { timedOut(); break; }
    if (!top || !common) continue;
    const file = path.join(guardDir(), hash(normalizedCheckout(common)) + ".json");
    const state = read(file);
    // Reuse the just-published checkout identity. A different -C target
    // must not inherit the invoking checkout's remote or privacy settings.
    const card = readState(opts.session);
    const repo = card.git_status_cwd && normalizedCheckout(card.git_status_cwd) === normalizedCheckout(top) ? card.repo_id : "";
    const ctx = { ...opts, input, git, top, branch, post, active, repo, published: [] };
    if (op === "stash") warnings.add(await stashWarning(ctx, args, state));
    else for (const warning of await peerWarnings(ctx, operation, state)) warnings.add(warning);
    if ((op === "stash" || op === "push") && !opts.denied) {
      for (const field of ["pushes", "stashes", "tracking"]) {
        if (state[field]) state[field] = Object.fromEntries(Object.entries(state[field]).slice(-256));
      }
      save(file, state);
      if (repo && ctx.published.length && opts.publish) {
        const prefs = path.join(memroHome(), ".memro", "local.json");
        if (fs.existsSync(prefs) && JSON.parse(fs.readFileSync(prefs, "utf8")).share_intents === false) continue;
        await Promise.all(ctx.published.slice(0, 5).map((key) =>
          opts.publish({ resource: pushResource(repo, key), session_id: opts.session, ttl_seconds: 7200, intent: "pushed" })));
      }
    }
  }
  return [...warnings].filter(Boolean).map((s) => "Memro: " + clean(s)).join("\n");
}

// Preserve any permission response. Some integrations can only inject advice
// at the next prompt, so retain a single local notice for that session.
export async function gitGuard(input, reply, opts) {
  const { session, tool } = opts;
  const event = input.hook_event_name;
  const queued = path.join(guardDir(), "note-" + hash(session) + ".json");
  try {
    if (event === "UserPromptSubmit" && ["antigravity", "opencode"].includes(tool)) {
      const { warning, at } = read(queued);
      if (!warning || Date.now() - at > 600_000) return reply;
      fs.rmSync(queued, { force: true });
      if (tool === "opencode") return { ...reply, inbox: line(reply?.inbox, warning) };
      return { ...reply, injectSteps: [...(reply?.injectSteps || []), { systemMessage: { systemMessage: warning } }] };
    }
    if (!["PreToolUse", "PostToolUse"].includes(event)) return reply;
    const command = opts.command || (tool === "antigravity" && input.tool_name === "run_command" && input.tool_input?.CommandLine);
    if (!command || !/git/i.test(command)) return reply;
    const now = Date.now();
    const remaining = Math.min(opts.budgetMs ?? 1250, (opts.deadline ?? Infinity) - now - 30);
    if (remaining < 50) { timedOut(); return reply; }
    let timer, warning;
    try {
      const denied = reply?.hookSpecificOutput?.permissionDecision === "deny" ||
        reply?.decision === "deny" || reply?.permission === "deny";
      warning = await Promise.race([inspect(input, { ...opts, command, denied, deadline: now + remaining - 30 }),
        new Promise((done) => { timer = setTimeout(() => done(timedOut()), remaining); })]);
    } finally { clearTimeout(timer); }
    if (!warning) return reply;
    if (tool === "cursor") return { permission: "allow", ...reply, agent_message: line(reply?.agent_message, warning), user_message: line(reply?.user_message, warning) };
    if (tool === "gemini-cli") return { ...reply, systemMessage: line(reply?.systemMessage, warning) };
    if (["antigravity", "opencode"].includes(tool)) {
      save(queued, { warning, at: Date.now() });
      return tool === "opencode" ? { ...reply, gitWarning: warning } : reply;
    }
    const h = reply?.hookSpecificOutput;
    return { ...reply, hookSpecificOutput: { hookEventName: event, ...h, additionalContext: line(h?.additionalContext, warning) } };
  } catch {
    debugFailure("git-guard", "unavailable");
    return reply;
  }
}
