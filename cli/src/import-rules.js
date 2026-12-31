// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "./child.js";
import { redactTask } from "./hook.js";

function readSource(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) return "";
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size > 65536) return "";
      return new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd));
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
}

export function bullets(text) {
  const lines = [];
  let fence = "", generated = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence) && !line.slice(fence.length).trim()) fence = "";
    } else if (generated) {
      if (line === "<!-- memro:end -->") generated = false;
    } else if (line === "<!-- memro:start -->") generated = true;
    else if (line.startsWith("```") || line.startsWith("~~~")) fence = line.slice(0, 3);
    else if (raw.startsWith("- ") || raw.startsWith("* ")) lines.push(raw.slice(2).trim());
  }
  return lines;
}

function parse(text, binary) {
  if (binary && path.isAbsolute(binary)) {
    try {
      const rows = JSON.parse(execFileSync(binary, [], { input: text, encoding: "utf8", timeout: 2000,
        stdio: ["pipe", "pipe", "ignore"], env: { SystemRoot: process.env.SystemRoot } }));
      if (Array.isArray(rows) && rows.every(s => typeof s === "string" && text.includes(s))) return rows;
    } catch { /* The Node implementation is always available. */ }
  }
  return bullets(text);
}

// Keep only digests locally. A partial import can resume after each receipt.
export async function importRules({ root, home, project, destination, save, binary = process.env.MEMRO_IMPORT_RULES_BINARY }) {
  if (!project || !destination) return 0;
  const dir = path.join(home, ".memro", "imported-rules");
  let count = 0;
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const text = readSource(path.join(root, name));
    if (!text || text.includes("\0") || /-----BEGIN [^\n]*PRIVATE KEY-----/.test(text)) continue;
    for (const content of parse(text, binary)) {
      if (!content || content.length > 1000 || content !== redactTask(content) || /[\x00-\x1f\x7f]/.test(content)) continue;
      const digest = createHash("sha256").update(JSON.stringify([destination, project, content])).digest("hex");
      const marker = path.join(dir, digest);
      if (fs.existsSync(marker)) continue;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const receipt = await save({ content, memory_type: "procedural", project_id: project, saved_by: name });
      if (![receipt?.id, receipt?.memory_id].some(id => typeof id === "string" && id.trim())) throw Error("Could not confirm the rule import.");
      fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
      count++;
    }
  }
  return count;
}
