// Per-session, local-only status state shared by the hook and the parallel
// conflict detector. Only the small, sanitized v1 status object is published.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const stateFile = (session) => path.join(process.env.MEMRO_HOOKS_DIR || path.join(os.homedir(), ".memro", "hooks"), `state-${String(session).replace(/[^\w-]/g, "_")}.json`);

export function readState(session) {
  try { return JSON.parse(fs.readFileSync(stateFile(session), "utf8")); }
  catch { return { state: "", at: 0, conflicts: [] }; }
}

export function writeState(session, state) {
  try {
    const file = stateFile(session);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  } catch { /* status refreshes on the next tool event */ }
}

const short = (value, max) => redact(value).replace(/\s+/g, " ").trim().slice(0, max);
function redact(value = "") {
  return String(value)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, "$1[redacted]")
    .replace(/\b(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}

/** Merge a detected conflict pair into the next status lease update. */
export function setConflicts(sessionId, conflicts = []) {
  const current = readState(sessionId);
  const safe = (Array.isArray(conflicts) ? conflicts : []).slice(0, 20).map((c) => ({
    with: short(c?.with, 120),
    with_branch: short(c?.with_branch, 120),
    with_checkout: short(c?.with_checkout, 180),
    files: (Array.isArray(c?.files) ? c.files : []).slice(0, 20).map((f) => ({
      path: short(f?.path, 240),
      lines: short(f?.lines, 40),
    })).filter((f) => f.path),
    since: short(c?.since, 40) || new Date().toISOString(),
  })).filter((c) => c.with && c.files.length);
  writeState(sessionId, {
    ...current,
    conflicts: safe,
    waiting_reason: safe.length ? "conflict" : (current.waiting_reason === "conflict" ? null : current.waiting_reason),
  });
}

/** Return only repo-relative paths and changed line ranges, never diff content. */
export function changedRanges(cwd) {
  let dir = path.resolve(cwd || process.cwd());
  while (path.dirname(dir) !== dir && !fs.existsSync(path.join(dir, ".git"))) dir = path.dirname(dir);
  if (!fs.existsSync(path.join(dir, ".git"))) return [];
  const git = (...args) => {
    try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000, maxBuffer: 2 * 1024 * 1024 }); }
    catch { return ""; }
  };
  const top = git("rev-parse", "--show-toplevel").trim();
  if (!top) return [];
  const branch = git("branch", "--show-current").trim();
  let base = branch ? git("config", `branch.${branch}.memro.base`).trim() : "";
  if (base && !git("rev-parse", "--verify", `${base}^{commit}`).trim()) base = "";
  if (!base) base = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}").trim();
  if (!base) base = git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").trim();
  if (!base) base = git("rev-parse", "--verify", "origin/main").trim() ? "origin/main" : "";
  if (!base) return [];
  const mergeBase = git("merge-base", base, "HEAD").trim();
  if (!mergeBase) return [];
  const remote = git("remote", "get-url", "origin").trim();
  const repo = remote.replace(/\.git$/, "").split(/[/:]/).pop() || path.basename(top);
  const diff = git("diff", "--no-ext-diff", "--unified=0", "--find-renames", mergeBase, "--");
  const out = [];
  let current = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      if (current && current.lines.length) out.push(current);
      const rel = line.slice(6).replaceAll("\\", "/");
      current = rel === "/dev/null" ? null : { path: `${repo}/${rel}`, lines: [] };
    } else if (current && line.startsWith("@@ ")) {
      const m = line.match(/\+(\d+)(?:,(\d+))?/);
      if (!m) continue;
      const start = Number(m[1]);
      const count = Number(m[2] ?? 1);
      const lo = count ? start : Math.max(1, start - 1);
      const hi = count ? start + count - 1 : lo;
      const range = `${lo}-${hi}`;
      if (!current.lines.includes(range)) current.lines.push(range);
    }
  }
  if (current && current.lines.length) out.push(current);

  // Untracked files have no diff yet. Record only their names and line spans.
  const tracked = new Set(out.map((f) => f.path.slice(repo.length + 1)));
  for (const rel of git("ls-files", "--others", "--exclude-standard").split(/\r?\n/).filter(Boolean)) {
    if (out.length >= 100) break;
    const clean = rel.replaceAll("\\", "/");
    if (tracked.has(clean)) continue;
    let count = 0;
    try { count = fs.readFileSync(path.join(top, rel), "utf8").split(/\r?\n/).length; } catch { continue; }
    out.push({ path: `${repo}/${clean}`, lines: [`1-${Math.max(1, count)}`] });
  }
  return out.slice(0, 100).map((f) => ({ path: short(f.path, 240), lines: f.lines.slice(0, 20) }));
}
