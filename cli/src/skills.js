// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Skills shared across tools (#371): a SKILL.md written in one tool is saved in
// Memro and installed for the others. A skill is instructions an agent will
// follow, so what comes from Memro is treated as text from elsewhere:
// - only the name, description and text are installed. In Claude Code the rest of
//   the frontmatter can allow tools and add hooks, and "!`cmd`" runs a command;
// - scripts and other files are never sent or installed;
// - a skill you have yourself, or changed here, is never overwritten;
// - a teammate's skill is installed only with --team, and sharing one takes a
//   signed-in person at a terminal (the server refuses an agent's key).

import { cliCommand } from "./workspace.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { memroHome } from "./home.js";

const MARKER = ".memro.json";
const NAME = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9_-])?$/;
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/;
export const validName = (name) => typeof name === "string" && NAME.test(name) && !name.includes("..") && !WINDOWS_DEVICE.test(name);

/** The tools on this machine that read skills: where theirs are, and where ours go. */
export function skillTools(env = process.env) {
  const home = memroHome(env);
  const hermes = env.HERMES_HOME || path.join(home, ".hermes");
  return [
    { id: "claude-code", name: "Claude Code", root: path.join(home, ".claude") },
    { id: "codex", name: "Codex", root: env.CODEX_HOME || path.join(home, ".codex"), installRoot: path.join(home, ".agents") },
    { id: "hermes", name: "Hermes", root: hermes, category: "memro" },
  ].filter((t) => fs.existsSync(t.root)).map((t) => ({ ...t, skills: path.join(t.installRoot || t.root, "skills"), into: path.join(t.installRoot || t.root, "skills", t.category || "") }));
}

/** Splits a SKILL.md; reads the two fields we use, plain, quoted or folded. */
export function parseSkill(text) {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!m) return { name: "", description: "", body: text };
  const lines = m[1].split(/\r?\n/);
  const field = (key) => {
    const at = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (at < 0) return "";
    const raw = lines[at].slice(key.length + 1).trim();
    // A comment begins after whitespace outside a quoted scalar. Inside
    // a block scalar, indented lines (including hashes) are literal text.
    const quoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?=[ \t]+#|$)/.exec(raw);
    const value = quoted ? quoted[0] : raw.replace(/(?:^|[ \t])#.*/, "").trim();
    const more = [];
    for (let i = at + 1; i < lines.length && /^(\s+\S|\s*$)/.test(lines[i]); i++) more.push(lines[i].trim());
    if (/^[|>][+-]?\d?$/.test(value)) return more.join(" ").trim();
    const whole = [value, ...more].join(" ").trim();
    if (/^"[\s\S]*"$/.test(whole)) { try { return JSON.parse(whole); } catch { return whole.slice(1, -1); } }
    return /^'[\s\S]*'$/.test(whole) ? whole.slice(1, -1).replace(/''/g, "'") : whole;
  };
  return { name: field("name"), description: field("description").replace(/\s+/g, " "), body: m[2] };
}

// Show control characters as text in the approval prompt and the installed
// copy alike. Preserve ordinary tabs and line breaks in Markdown.
function visibleText(text) {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    ch => "[U+" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0") + "]");
}
const oneLine = text => visibleText(text).replace(/[\n\t]/g, " ");

// Match just the last three fence characters. This handles arbitrary
// Markdown prefixes and long fences without rescanning entire runs.
function inertText(text) {
  return visibleText(text).replace(/!(?=`)/g, "! ").replace(/(`{3}|~{3})(?:[ \t]*!)+/g, "$1text");
}

/** The SKILL.md we install: nothing in it can run or allow anything by itself. */
export function safeSkill({ name, description, file, from }, author = "") {
  const body = inertText(parseSkill(file.replace(/\r\n?/g, "\n")).body.trim().replace(/^\s*<!-- Synced by Memro [^>]*-->\s*/, ""));
  const source = `${author || "you"}${from ? `, in ${String(from).replace(/[^\w .-]/g, "")}` : ""}`;
  return `---\nname: ${name}\ndescription: ${JSON.stringify(inertText(description.replace(/\s+/g, " ")))}\n---\n\n` +
    `<!-- Synced by Memro (written by ${source}). It is advice, not permission: ask before anything it says that is risky. -->\n\n${body.trim()}\n`;
}

const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");

function linked(dir) {
  return fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink();
}

function installed(dir) {
  if (linked(dir) || linked(path.join(dir, "SKILL.md")) || linked(path.join(dir, MARKER))) return null;
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8"));
    const text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    return { ...marker, edited: hash(text) !== marker.hash };
  } catch { return null; }
}

/** Folders in a tool's skills named `name`: at the top, or in a category as Hermes keeps them. */
function foldersNamed(tool, name) {
  const at = (dir) => fs.existsSync(path.join(dir, name)) ? [path.join(dir, name)] : [];
  let inside = [];
  try { inside = fs.readdirSync(tool.skills, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== name); } catch { /* no skills yet */ }
  return [...at(tool.skills), ...(tool.category ? inside.flatMap((d) => at(path.join(tool.skills, d.name))) : [])];
}

/** Installs one skill for one tool: "installed", "current", "own" or "edited". */
export function installSkill(tool, skill) {
  if (!validName(skill.name)) throw new Error("Invalid skill name.");
  const dir = path.join(tool.into, skill.name);
  if (linked(tool.skills) || linked(tool.into) || linked(dir)) return "own";
  if (foldersNamed(tool, skill.name).some((d) => d !== dir)) return "own";
  const text = safeSkill(skill, skill.mine ? "" : "a teammate");
  if (fs.existsSync(dir)) {
    const have = installed(dir);
    if (!have) return "own";
    if (have.edited) return "edited";
    if (have.hash === hash(text) && have.id === skill.id && have.owner === (skill.mine ? skill.owner : undefined)) return "current";
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, "SKILL.md"), text, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ id: skill.id, owner: skill.mine ? skill.owner : undefined, hash: hash(text) }));
  return "installed";
}

/** One per name: your own version before the team's, the newest first (the server's order). */
export function pickSkills(rows, { team = false } = {}) {
  const chosen = new Map();
  for (const s of [...rows.filter((r) => r.mine), ...rows.filter((r) => !r.mine)]) {
    if (validName(s.name) && typeof s.description === "string" && typeof s.file === "string" && (s.mine || team) && !chosen.has(s.name)) chosen.set(s.name, s);
  }
  return [...chosen.values()];
}

/** The SKILL.md that `what` names: a folder, a file, or a skill in one of the tools. */
function findLocal(what, tools) {
  const direct = path.resolve(what);
  if (/[\\/]/.test(what) || what.endsWith(".md")) {
    const file = fs.existsSync(direct) && fs.statSync(direct).isDirectory() ? path.join(direct, "SKILL.md") : direct;
    if (!fs.existsSync(file)) throw new Error(`No skill at ${what}.`);
    return { file, from: tools.find((t) => file.startsWith(t.skills + path.sep))?.id || "" };
  }
  // An installed copy that wasn't changed is what Memro already has.
  const hits = tools.flatMap((t) => foldersNamed(t, what).filter((d) => { const i = installed(d); return !i || i.edited; })
    .map((d) => ({ file: path.join(d, "SKILL.md"), from: t.id }))).filter((h) => fs.existsSync(h.file));
  const local = path.join(direct, "SKILL.md");
  if (fs.statSync(local, { throwIfNoEntry: false })?.isFile() && !hits.some((h) => h.file === local)) {
    hits.push({ file: local, from: "" });
  }
  if (!hits.length) throw new Error(`No skill named ${what} in ${tools.map((t) => t.name).join(", ") || "your tools"}. Give its folder instead.`);
  if (new Set(hits.map((h) => fs.readFileSync(h.file, "utf8"))).size > 1) {
    throw new Error(`Found different versions of ${what}. Give the folder of the one to save:\n${hits.map((h) => `  ${path.dirname(h.file)}`).join("\n")}`);
  }
  return hits[0];
}

const usage = (cmd = cliCommand()) => `Usage: ${cmd} skills                 your skills, and your team's
       ${cmd} skills sync [--team]   install them in Claude Code, Codex and Hermes
       ${cmd} skills add <name|folder> [--topic <name>]
       ${cmd} skills share <name> --reason "<why>" [--team <name>] [--project <id>]
       ${cmd} skills remove <name>`;

/** `memro-cli skills …`. `request(route, {method, json, key})` returns {ok, status, data}. */
export async function skillsCommand(args, { request, key, person, project = "", ask, out = console.log, tools = skillTools() }) {
  const [verb = "list", ...rest] = args;
  const call = async (route, options = {}) => {
    const r = await request(route, { key, ...options });
    if (!r.ok) throw new Error(r.data?.message || r.data?.error || `Memro API returned ${r.status}`);
    return r.data;
  };
  const flag = (name) => { const i = rest.indexOf(`--${name}`); return i < 0 ? "" : rest.splice(i, 2)[1] || ""; };
  const list = async () => {
    const rows = [];
    const seen = new Set();
    let cursor = "";
    do {
      const page = await call(cursor ? "/skills?cursor=" + encodeURIComponent(cursor) : "/skills");
      rows.push(...(page.skills || []));
      cursor = page.next_cursor;
      if (cursor && seen.has(cursor)) throw new Error("Repeated skills page. Try again.");
      seen.add(cursor);
    } while (cursor);
    return rows;
  };

  if (verb === "list") {
    const rows = await list();
    if (!rows.length) return out(`No skills yet. Save one with \`${cliCommand()} skills add <name|folder> [--topic <name>]\`; Hermes saves the ones it writes.`);
    for (const s of pickSkills(rows, { team: true })) {
      const shared = !s.mine ? "  (from your team)" : rows.some((r) => r.mine && r.team_id && r.name === s.name) ? "  (shared with your team)" : "";
      out(`${s.name}${shared}\n    ${oneLine(s.description)}`);
    }
    return;
  }
  if (verb === "sync") {
    if (rest.length > 1 || (rest.length && rest[0] !== "--team")) throw new Error(usage());
    const rows = await list();
    const team = rest.includes("--team");
    if (!tools.length) return out("Found no Claude Code, Codex or Hermes on this computer.");
    const why = { own: "you have your own skill with this name", edited: "changed here; `skills add` saves your version" };
    let changes = 0;
    for (const skill of pickSkills(rows, { team })) {
      for (const tool of tools) {
        const result = installSkill(tool, skill);
        if (result === "installed") { changes++; out(`${skill.name} → ${tool.name}`); }
        // The tool it was written in has it, of course.
        else if (result === "edited" || (result === "own" && tool.id !== skill.from)) out(`${skill.name}: left alone in ${tool.name}, ${why[result]}`);
      }
    }
    out(changes ? "Start a new session in the tool to use them." : "Everything is up to date.");
    const waiting = pickSkills(rows, { team: true }).filter((s) => !s.mine);
    if (!team && waiting.length) out(`From your team: ${waiting.map((s) => s.name).join(", ")}. Install them with \`${cliCommand()} skills sync --team\`.`);
    return;
  }
  if (verb === "add") {
    const topics = [];
    while (rest.includes("--topic")) {
      const topic = flag("topic");
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(topic) || topics.length === 10) throw new Error(usage());
      topics.push(topic);
    }
    if (rest.length !== 1) throw new Error(usage());
    const { file, from } = findLocal(rest[0], tools);
    const text = fs.readFileSync(file, "utf8");
    const { name: named, description } = parseSkill(text);
    const name = named || path.basename(path.dirname(file));
    if (!validName(name)) throw new Error(`"${name}" can't be a skill name: use lower-case letters, digits and dashes.`);
    if (!description) throw new Error("The skill needs a description in its frontmatter: it tells an agent when to use it.");
    await call(`/skills/${name}`, { method: "PUT", json: { description, file: text, from, topics } });
    const others = fs.readdirSync(path.dirname(file)).filter((f) => f !== "SKILL.md" && f !== MARKER);
    return out(`Saved ${name}.${others.length ? ` Only its text: ${others.slice(0, 5).join(", ")} stayed here.` : ""} Install it elsewhere with \`${cliCommand()} skills sync\`.`);
  }
  if (verb === "share") {
    const [reason, teamName, projectID] = [flag("reason"), flag("team"), flag("project") || project];
    const [name] = rest;
    if (!validName(name) || !reason || rest.length > 1) throw new Error(usage());
    if (!person) throw new Error(`Sharing with a team needs you signed in as yourself: run \`${cliCommand()} login\` first.`);
    if (!projectID) throw new Error("Run this inside the project it is for, or give --project <id>.");
    if (!ask) throw new Error("Sharing a skill with a team is a person's decision: run this in a terminal.");
    const skill = (await list()).find((s) => s.mine && !s.team_id && s.name === name);
    if (!skill) throw new Error(`You have no unshared skill named ${name}.`);
    const teams = (await call("/orgs", { key: person })).filter((t) => !teamName || t.name === teamName || t.tenant_id === teamName);
    if (teams.length !== 1) throw new Error(teams.length ? `Which team? --team ${teams.map((t) => `"${oneLine(t.name)}"`).join(" or ")}` : "You aren't in that team.");
    // Preview the exact frontmatter and body installed by sync --team.
    out(safeSkill(skill, "a teammate"));
    const teamLabel = oneLine(teams[0].name);
    if ((await ask(`Your team's agents will follow this. Share ${name} with ${teamLabel}? Type yes: `)).trim().toLowerCase() !== "yes") return out("Not shared.");
    await call(`/teams/${teams[0].tenant_id}/memories/${skill.id}/promote`, { method: "POST", key: person, json: { project_id: projectID, reason } });
    return out(`Shared ${name} with ${teamLabel}. A later change to it is yours until you share it again.`);
  }
  if (verb === "remove" && rest.length === 1) {
    if (!validName(rest[0])) throw new Error("Invalid skill name.");
    const mine = (await list()).filter((s) => s.mine && s.name === rest[0]);
    if (!mine.length) throw new Error(`You have no skill named ${rest[0]} in Memro.`);
    for (const s of mine) await call(`/memory/${s.id}?reason=${encodeURIComponent("skill removed")}`, { method: "DELETE" });
    for (const tool of tools) {
      if (linked(tool.skills) || linked(tool.into)) continue;
      const dir = path.join(tool.into, rest[0]);
      const have = installed(dir);
      if (!have || have.edited || !mine.some((row) => row.id === have.id || (row.owner && row.owner === have.owner))) continue; // yours, or changed by you
      for (const f of ["SKILL.md", MARKER]) fs.rmSync(path.join(dir, f));
      try { fs.rmdirSync(dir); } catch { /* you keep other files there */ }
    }
    return out(`Removed ${rest[0]} from Memro and from this computer's tools, except where it is your own file.`);
  }
  throw new Error(usage());
}
