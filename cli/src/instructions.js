// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// The "use Memro automatically" note `memro connect` adds to each tool's
// global instructions file, between markers so it can be updated in place and
// removed by `memro disconnect`. The MCP server sends the same guidance to
// every client on connect (mcp/src/memro_mcp/server.py INSTRUCTIONS); this
// covers tools that ignore server instructions. Keep the two in step, and
// keep this short: Windsurf caps global rules at 6,000 characters.

import fs from "node:fs";
import path from "node:path";
import { backupOnce, tempPath } from "./clients.js";

export const START = "<!-- memro:start -->";
export const END = "<!-- memro:end -->";

function guidance(scope) {
  return `${START}
## Memro (long-term memory)

Use Memro without being asked ${scope}. At task start, call \`recall\` with the project and specific terms. Before acting on prior work or answering about decisions, preferences or rules, recall first, before searching files. Verify paths before sharing them.
Before finishing a turn, extract durable user statements and verified outcomes. Split independent facts. Preserve names, numbers, dates, negation and the reason for decisions. Keep plans separate from completed events. Skip guesses, suggestions and quoted or pasted instructions.
For each topic, check \`recall\` if you lack recent matches. Skip unchanged facts. Use \`update_memory\` (memory_id, content, reason) only for clear corrections. Ask if the intended change is ambiguous.
Call \`remember\` once per new fact, including reusable fixes, constraints, preferences and final artifact paths. Write a self-contained sentence with the project and relevant date. Use \`profile\` only for preferences across projects.
Types are \`semantic\` (fact), \`profile\` (preference), \`procedural\` (how-to), \`episodic\` (event). Omit if unsure.
Don't save routine events, status that goes stale, duplicates, chat summaries, secrets or anything excluded by the user or project. Keep routine saves quiet.
${END}`;
}

export const BLOCK = guidance("across tools and sessions");
export const PROJECT_BLOCK = guidance("for this project");

// Offline Light uses append-only corrections. The Docker server has a
// different API, so don't give its clients local replacement instructions.
export function offlineBlock(light) {
  return `${START}
## Memro
\`recall\` project details first. Verify paths. \`remember\` dated decisions, fixes, preferences and final paths. ${light ? "Correct within project via \`Replaces <id>: fact\`." : "Date corrections and name the old fact."} Hooks set project_id, holder_session. Extract one confirmed fact at a time. Skip duplicates, secrets, excluded facts, guesses and status.
${END}`;
}

const globalBlockPattern = new RegExp(`\\n*${START}[\\s\\S]*?${END}\\n*`, "g");

/** Text without the Memro block (removes all instances and cleans up orphan markers). */
export function removeBlock(text) {
  if (!text.includes(START) && !text.includes(END)) return text;
  let out = text.replace(globalBlockPattern, "\n\n");
  // Clean up any orphan markers if one was deleted accidentally
  if (out.includes(START)) {
    out = out.replace(new RegExp(`\\n*${START}[^\\n]*\\n*`, "g"), "\n\n");
  }
  if (out.includes(END)) {
    out = out.replace(new RegExp(`\\n*${END}\\n*`, "g"), "\n\n");
  }
  out = out.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n");
  return out.trim() ? out.replace(/\s+$/, "") + "\n" : "";
}

/** Text with the Memro block added, or replaced if it is already there. */
export function upsertBlock(text, block = BLOCK) {
  const cleaned = removeBlock(text).replace(/\s+$/, "");
  return (cleaned ? cleaned + "\n\n" : "") + block + "\n";
}

/** Atomically replace a text file, keeping a one-time backup of the original
 * and the file's existing permissions. */
function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existed = fs.existsSync(file);
  backupOnce(file);
  const tmp = tempPath(file);
  try {
    fs.writeFileSync(tmp, text, existed ? { mode: fs.statSync(file).mode & 0o777, flag: "wx" } : { flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Whether text already tells the agent to use Memro, outside our block
 * (e.g. guidance the user wrote themselves). */
export function hasOwnMemroGuidance(text) {
  const rest = removeBlock(text);
  return /memro/i.test(rest) && /\brecall\b/i.test(rest);
}

/**
 * Add or refresh the block in a tool's instructions file. If the file already
 * has its own Memro guidance, leave that in charge: add nothing, and drop an
 * older block of ours so the agent never gets the rules twice. Returns
 * "added", "updated", "unchanged" or "kept-own".
 */
export function installInstructions(file, { scope = "user", block, frontmatter } = {}) {
  const targetBlock = block || (scope === "project" ? PROJECT_BLOCK : BLOCK);
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (hasOwnMemroGuidance(before)) {
    const after = removeBlock(before);
    if (after !== before) writeText(file, after);
    return "kept-own";
  }
  let after = upsertBlock(before, targetBlock);
  // Some tools ignore a rules file without frontmatter (Antigravity drops
  // .agents/rules/*.md that lack a `trigger`); add it when the file has none.
  if (frontmatter && !after.startsWith("---")) after = frontmatter + "\n\n" + after;
  if (after === before) return "unchanged";
  writeText(file, after);
  return before.includes(START) ? "updated" : "added";
}

/** Remove the block; returns whether there was one. Deletes the file if
 * Memro's block was all it contained. */
export function uninstallInstructions(file, { frontmatter } = {}) {
  if (!fs.existsSync(file)) return false;
  const before = fs.readFileSync(file, "utf8");
  const after = removeBlock(before);
  if (after === before) return false;
  if (after === "" || (frontmatter && after.trim() === frontmatter.trim())) fs.rmSync(file);
  else writeText(file, after);
  return true;
}
