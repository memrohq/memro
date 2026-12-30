// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Wakes an idle Antigravity agent when Memro has a message for it. `memro send`
// drops a file in ~/.memro/wake/antigravity/ naming the agent's folder; the
// window that has that folder open sends the agent one fixed line, and the
// agent's Memro hook then delivers the message itself. Only a file the user's
// own account wrote can trigger it (no URL handler, which any web page could
// open), and nothing from the message is ever typed as a prompt.
const vscode = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const WAKE = "You have a new Memro message available in your inbox. Keep working on your current task; only change direction if the user explicitly asks you to.";
// Antigravity's own command for sending a prompt to its agent panel.
const SEND = "antigravity.sendPromptToAgentPanel";

const norm = (p) => path.resolve(String(p || "")).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const inside = (folder, root) => folder === root || folder.startsWith(root + "/");

/** Files for this window: their folder is (inside) one of its workspace folders. */
function claimable(dir, folders, now = Date.now()) {
  // Both sides normalised the same way (drive letters and separators on Windows).
  const roots = folders.map(norm);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^[\w-]+\.json$/.test(n)); } catch { return []; }
  const mine = [];
  for (const name of names) {
    const file = path.join(dir, name);
    let wake;
    try { wake = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
    // Stale wakes (older than 10 minutes) are dropped, never acted on.
    if (!(now - Number(wake.at) < 10 * 60 * 1000)) { try { fs.rmSync(file, { force: true }); } catch {} continue; }
    if (roots.some((root) => inside(norm(wake.folder), root))) mine.push(file);
  }
  return mine;
}

function activate(context) {
  const dir = path.join(process.env.MEMRO_HOME || os.homedir(), ".memro", "wake", "antigravity");
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return; }
  // Tells `memro send` this machine can wake Antigravity agents.
  try { fs.writeFileSync(path.join(dir, ".ready"), String(Date.now()), { mode: 0o600 }); } catch {}
  let timer;
  const take = () => {
    const files = claimable(dir, (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath));
    if (!files.length) return;
    let ours = false;
    // Whichever window removes the file first acts on it, once.
    for (const file of files) { try { fs.rmSync(file); ours = true; } catch {} }
    if (!ours) return;
    // The outcome is kept in .last, so a wake that didn't work can be diagnosed.
    const note = (outcome) => { try { fs.writeFileSync(path.join(dir, ".last"), JSON.stringify({ at: Date.now(), outcome }), { mode: 0o600 }); } catch {} };
    vscode.commands.getCommands(true).then((all) => {
      if (!all.includes(SEND)) return note("this Antigravity has no " + SEND);
      return vscode.commands.executeCommand(SEND, WAKE).then(() => note("sent"), (err) => note("failed: " + (err?.message || err)));
    }, (err) => note("failed: " + (err?.message || err)));
  };
  const watcher = fs.watch(dir, () => { clearTimeout(timer); timer = setTimeout(take, 200); });
  context.subscriptions.push({ dispose: () => { watcher.close(); clearTimeout(timer); } });
  take();
}

function deactivate() {}

module.exports = { activate, deactivate, claimable, WAKE };
