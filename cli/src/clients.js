// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// MCP clients `memro connect` knows how to configure. Each entry says where
// the client keeps its MCP config, how to tell it is installed, and how to add
// or remove the Memro server in that file's format.

import { execFileSync, spawnSync } from "./child.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memroHome } from "./home.js";
import { onPath } from "./workspace.js";

export { onPath };
import { expectedHookVersion, hookSource, hookUpdatesEnabled, installingHooks, readHookVersion, shouldReplaceHook } from "./hook-version.js";

export const SERVER_NAME = "memro";
export const MCP_REMOTE_VERSION = "0.15.1";

const home = () => memroHome();
const appData = () => process.env.APPDATA || path.join(home(), "AppData", "Roaming");
const xdgConfig = () => process.env.XDG_CONFIG_HOME || path.join(home(), ".config");
const zedSettings = () => (process.platform === "win32"
  ? path.join(appData(), "Zed", "settings.json")
  : path.join(xdgConfig(), "zed", "settings.json"));

/** Per-OS application-support directory (VS Code, Claude Desktop). */
function appSupport(...parts) {
  if (process.platform === "darwin") return path.join(home(), "Library", "Application Support", ...parts);
  if (process.platform === "win32") return path.join(appData(), ...parts);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), ...parts);
}

const bearer = (key) => ({ Authorization: `Bearer ${key}` });

/** With --env-key, tools that can read the key from the environment get a
 * reference to this variable instead of the key, so the file is safe to commit. */
export const KEY_ENV = "MEMRO_API_KEY";
const authHeader = ({ apiKey, envKey }) => (envKey ? `Bearer \${${KEY_ENV}}` : `Bearer ${apiKey}`);

/** The MCP URL for one tool, tagged with ?session_id=<tool id> and the tool
 * set to list (?tools=). The hosted MCP
 * is stateless, so this is how it tells tools on the same key apart when they
 * claim work (memro ADR 0019): each tool is its own lease holder. */
export function withSession(mcpUrl, sessionId, tools) {
  const u = new URL(mcpUrl);
  if (!u.searchParams.has("session_id")) u.searchParams.set("session_id", sessionId);
  // Desktop chat starts with memory only. Coding clients keep coordination.
  if (tools) u.searchParams.set("tools", tools);
  else if (!u.searchParams.has("tools")) u.searchParams.set("tools", sessionId === "claude-desktop" ? "lite" : MCP_TOOLS);
  return u.toString();
}
export const MCP_TOOLS = "developer";

// --- JSON helpers ----------------------------------------------------------------

/** Read a JSON config. Missing → {}. Unparseable (e.g. JSONC) → throws. */
export function readJSON(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} is not plain JSON (comments?); add Memro to it by hand`);
  }
}

/** Write a config, keeping a one-time backup of the original and restricting
 * permissions, since the file now holds an API key. The new text goes to a
 * temporary file that replaces the config in one rename, so a crash or a
 * concurrent reader never sees a half-written file. */
const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

/** Keeps the first version of a config file we change. A repository can plant symlinks,
 * so only a regular file is copied, and never onto an existing path or link. */
export function backupOnce(file, mode) {
  const backup = `${file}.memro-backup`;
  if (!lstat(file)?.isFile() || lstat(backup)) return;
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  if (mode !== undefined) try { fs.chmodSync(backup, mode); } catch { /* not supported on this FS */ }
}

/** A temp file next to `file` that nothing else can have planted (created with wx). */
export const tempPath = (file) => `${file}.memro-tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;

export function writeFileSafely(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  backupOnce(file, 0o600);
  const tmp = tempPath(file);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    try { fs.chmodSync(tmp, 0o600); } catch { /* not supported on this FS */ }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const writeJSON = (file, data) => writeFileSafely(file, JSON.stringify(data, null, 2) + "\n");

/** A client whose config is a JSON object with servers under `key`. */
function jsonClient({
  id,
  name,
  aliases = [],
  file,
  detect,
  key = "mcpServers",
  entry,
  rules,
  rulesFrontmatter,
  legacyFiles = () => [],
  supportsScope = () => true,
}) {
  /** Drop our server from a file an older memro-cli wrote to by mistake;
   * delete the file if nothing else is left in it. */
  const removeFrom = (target) => {
    if (!fs.existsSync(target)) return;
    let cfg;
    try { cfg = readJSON(target); } catch { return; }
    if (!cfg[key]?.[SERVER_NAME]) return;
    delete cfg[key][SERVER_NAME];
    if (!Object.keys(cfg[key]).length) delete cfg[key];
    if (Object.keys(cfg).length) writeJSON(target, cfg);
    else fs.rmSync(target);
  };
  return {
    id,
    name,
    aliases,
    supportsScope,
    rulesFrontmatter,
    file: (scope = "user", cwd = process.cwd()) => file(scope, cwd),
    detect: (opts = {}) => {
      const scope = typeof opts === "string" ? opts : (opts?.scope || "user");
      const cwd = opts?.cwd || process.cwd();
      return detect ? detect(scope, cwd) : false;
    },
    rules: rules ? (scope = "user", cwd = process.cwd()) => rules(scope, cwd) : () => null,
    add(conn, { scope = "user", cwd = process.cwd() } = {}) {
      const target = file(scope, cwd);
      const cfg = readJSON(target);
      cfg[key] = { ...(cfg[key] || {}), [SERVER_NAME]: conn.stdio ? stdioEntry(id, conn.stdio) : entry(conn) };
      writeJSON(target, cfg);
      for (const old of legacyFiles(scope, cwd)) if (old !== target) removeFrom(old);
    },
    remove({ scope = "user", cwd = process.cwd() } = {}) {
      const target = file(scope, cwd);
      if (!fs.existsSync(target)) return false;
      const cfg = readJSON(target);
      if (!cfg[key]?.[SERVER_NAME]) return false;
      delete cfg[key][SERVER_NAME];
      writeJSON(target, cfg);
      return true;
    },
  };
}

const exists = (...p) => fs.existsSync(path.join(...p));


/** A desktop app is installed: its app bundle or program folder exists, or
 * its command is on PATH. A leftover settings folder does not count. */
function appInstalled({ mac, win, linux = [], cmd }) {
  if (cmd && onPath(cmd)) return true;
  if (process.platform === "darwin") return ["/Applications", path.join(home(), "Applications")].some((d) => exists(d, `${mac}.app`));
  if (process.platform === "win32") return exists(process.env.LOCALAPPDATA || path.join(home(), "AppData", "Local"), "Programs", win);
  return linux.some((p) => fs.existsSync(p));
}

// --- Codex (TOML) ------------------------------------------------------------------

const CODEX_HEADER = `[mcp_servers.${SERVER_NAME}]`;

/** Remove the [mcp_servers.memro] table (and its sub-tables) from TOML text. */
export function stripCodexServer(text) {
  const lines = text.split("\n");
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith("[")) {
      skipping = t === CODEX_HEADER || t.startsWith(`[mcp_servers.${SERVER_NAME}.`);
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

const tomlString = (s) => JSON.stringify(s); // JSON strings are valid TOML basic strings

const codex = {
  id: "codex",
  name: "Codex",
  aliases: [],
  supportsScope: () => true,
  file: (scope = "user", cwd = process.cwd()) => {
    return scope === "project"
      ? path.join(cwd, ".codex", "config.toml")
      : path.join(process.env.CODEX_HOME || path.join(home(), ".codex"), "config.toml");
  },
  detect: (opts = {}) => {
    const scope = typeof opts === "string" ? opts : (opts?.scope || "user");
    const cwd = opts?.cwd || process.cwd();
    if (scope === "project") {
      return exists(cwd, ".codex") || exists(cwd, "AGENTS.md") || exists(process.env.CODEX_HOME || path.join(home(), ".codex")) || onPath("codex");
    }
    // Installed but never run has no ~/.codex yet (#568).
    return exists(process.env.CODEX_HOME || path.join(home(), ".codex")) || onPath("codex");
  },
  rules: (scope = "user", cwd = process.cwd()) => {
    return scope === "project"
      ? path.join(cwd, "AGENTS.md")
      : path.join(process.env.CODEX_HOME || path.join(home(), ".codex"), "AGENTS.md");
  },
  supportsEnvKey: true,
  add({ mcpUrl, apiKey, envKey, stdio }, { scope = "user", cwd = process.cwd() } = {}) {
    const target = codex.file(scope, cwd);
    const current = fs.existsSync(target) ? stripCodexServer(fs.readFileSync(target, "utf8")) : "";
    const block = stdio ? [
      CODEX_HEADER,
      `command = ${tomlString(stdio.command)}`,
      `args = [${stdio.args.map(tomlString).join(", ")}]`,
    ].join("\n") : [
      CODEX_HEADER,
      `url = ${tomlString(mcpUrl)}`,
      envKey
        ? `bearer_token_env_var = ${tomlString(KEY_ENV)}`
        : `http_headers = { Authorization = ${tomlString(`Bearer ${apiKey}`)} }`,
    ].join("\n");
    writeFileSafely(target, (current ? current + "\n\n" : "") + block + "\n");
  },
  remove({ scope = "user", cwd = process.cwd() } = {}) {
    const target = codex.file(scope, cwd);
    if (!fs.existsSync(target)) return false;
    const text = fs.readFileSync(target, "utf8");
    if (!text.includes(CODEX_HEADER)) return false;
    writeFileSafely(target, stripCodexServer(text) + "\n");
    return true;
  },
};

// --- The catalogue --------------------------------------------------------------------

/** Where `claude` is. On Windows cmd.exe looks in the current folder before PATH, and a
 * repository could ship its own claude.cmd, so only absolute PATH folders count. */
export function claudePath(env = process.env, platform = process.platform) {
  if (platform !== "win32") return "claude";
  const exts = (env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean);
  for (const dir of (env.PATH || env.Path || "").split(";")) {
    if (!path.win32.isAbsolute(dir) || !/^([A-Za-z]:|\\\\)/.test(dir)) continue;
    for (const ext of exts) {
      const file = path.win32.join(dir, `claude${ext.toLowerCase()}`);
      if (fs.existsSync(file)) return file;
    }
  }
  return "";
}

export function runClaudeCLI(args, { cwd } = {}) {
  const bin = claudePath();
  if (!bin) return false;
  const shell = /\.(cmd|bat)$/i.test(bin); // npm installs claude.cmd, which needs cmd.exe
  try {
    execFileSync(shell ? `"${bin}"` : bin, args, { stdio: "ignore", timeout: 30_000, shell, cwd });
    return true;
  } catch {
    return false;
  }
}

const hasClaudeCLI = () => !process.env.MEMRO_NO_CLAUDE_CLI && runClaudeCLI(["--version"]);

/** Why a tool on PATH won't start, e.g. when npm skipped Claude Code's install script (#571). */
export function startProblem(id) {
  if (id === "claude-code" && onPath("claude")) {
    return claudePath() && !runClaudeCLI(["--version"])
      ? "Claude Code is installed but doesn't start. Reinstall it with: npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code"
      : "";
  }
  if (id === "codex" && onPath("codex")) {
    try {
      execFileSync("codex", ["--version"], { stdio: "ignore", timeout: 15_000, shell: process.platform === "win32" });
    } catch {
      return "Codex is installed but doesn't start. Reinstall it with: npm install -g @openai/codex";
    }
  }
  return "";
}

const claudeCode = {
  id: "claude-code",
  name: "Claude Code",
  aliases: ["claude", "claudecode"],
  supportsScope: (scope) => scope === "user" || scope === "project",
  // Claude Code expands ${VAR} in .mcp.json and ~/.claude.json.
  supportsEnvKey: true,
  // Project-scoped servers live in the project's .mcp.json (what
  // `claude mcp add --scope project` writes); user scope in ~/.claude.json.
  file: (scope = "user", cwd = process.cwd()) => {
    return scope === "project" ? path.join(cwd, ".mcp.json") : path.join(home(), ".claude.json");
  },
  detect: (opts = {}) => {
    const scope = typeof opts === "string" ? opts : (opts?.scope || "user");
    const cwd = opts?.cwd || process.cwd();
    if (scope === "project") {
      return exists(cwd, ".mcp.json") || exists(cwd, ".claude") || exists(cwd, "CLAUDE.md") || hasClaudeCLI() || exists(home(), ".claude.json") || exists(home(), ".claude");
    }
    return exists(home(), ".claude.json") || exists(home(), ".claude") || hasClaudeCLI();
  },
  rules: (scope = "user", cwd = process.cwd()) => {
    return scope === "project" ? path.join(cwd, "CLAUDE.md") : path.join(home(), ".claude", "CLAUDE.md");
  },
  add(conn, { scope = "user", cwd = process.cwd() } = {}) {
    // On Windows the CLI runs through cmd.exe, which splits the header at its
    // spaces, so edit the file there instead. A key itself is never put in the
    // CLI's arguments, where other users of this computer can read it.
    if (process.platform !== "win32" && conn.envKey && hasClaudeCLI()) {
      runClaudeCLI(["mcp", "remove", "--scope", scope, SERVER_NAME], { cwd });
      if (runClaudeCLI(["mcp", "add", "--transport", "http", "--scope", scope, SERVER_NAME, conn.mcpUrl,
        "--header", `Authorization: ${authHeader(conn)}`], { cwd })) return;
    }
    const target = claudeCode.file(scope, cwd);
    const cfg = readJSON(target);
    cfg.mcpServers = { ...(cfg.mcpServers || {}), [SERVER_NAME]: conn.stdio ? stdioEntry("claude-code", conn.stdio) : { type: "http", url: conn.mcpUrl, headers: { Authorization: authHeader(conn) } } };
    writeJSON(target, cfg);
  },
  remove({ scope = "user", cwd = process.cwd() } = {}) {
    if (hasClaudeCLI()) {
      const ok = runClaudeCLI(["mcp", "remove", "--scope", scope, SERVER_NAME], { cwd });
      if (ok) return true;
    }
    const target = claudeCode.file(scope, cwd);
    if (!fs.existsSync(target)) return false;
    const cfg = readJSON(target);
    if (!cfg.mcpServers?.[SERVER_NAME]) return false;
    delete cfg.mcpServers[SERVER_NAME];
    writeJSON(target, cfg);
    return true;
  },
};

// --- Coordination hooks (src/hook.js) ---------------------------------------------------

export const HOOK_FILE = () => path.join(home(), ".memro", "hooks", "memro-hook.mjs");
const codexHome = () => process.env.CODEX_HOME || path.join(home(), ".codex");
const opencodeConfig = () => process.env.OPENCODE_CONFIG_DIR || path.join(xdgConfig(), "opencode");
const opencodeV2 = (v1) => path.join(path.dirname(v1), "memro-coordination", "index.js");
const copilotHome = () => process.env.COPILOT_HOME || path.join(home(), ".copilot");
// Our entries are the ones running a script from ~/.memro/hooks/ (memro-cli
// 0.1.8 called it claude-code.mjs). Cursor's entries are flat, the others nest.
const hookCommand = (hook) => hook?.command ?? hook?.powershell ?? hook?.bash;
const isMemroHook = (hook) => hookCommand(hook)?.includes(".memro/hooks/");
const isOurs = (group) => isMemroHook(group) || group?.hooks?.some(isMemroHook);

function withoutMemro(groups) {
  return groups.flatMap((group) => {
    if (isMemroHook(group)) return [];
    if (!isOurs(group)) return [group];
    const hooks = group.hooks.filter((hook) => !isMemroHook(hook));
    return hooks.length ? [{ ...group, hooks }] : [];
  });
}

/** The folder of this Node that will still hold it after an upgrade: the one on
 * PATH (Homebrew's is a link to the versioned folder), except a folder that is
 * only there for this run. */
export function nodeDir({ env = process.env, execPath = process.execPath } = {}) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
  const self = real(execPath) || execPath;
  const exe = process.platform === "win32" ? "node.exe" : "node";
  const dirs = (env.PATH || env.Path || "").split(path.delimiter)
    .filter((d) => path.isAbsolute(d) && !/[\\/](node_modules|fnm_multishells)[\\/]/.test(d + path.sep));
  return dirs.find((d) => real(path.join(d, exe)) === self) || path.dirname(self);
}

const PLAIN = /^[^\s"'`$%&|<>^()!;,]+$/; // needs no quotes in any Windows shell

/** A Windows path as one unquoted word, or null: PowerShell takes a quoted
 * command for text and `cmd /c` mangles it, so spaces go by the 8.3 name. */
function plainWindowsPath(file) {
  let p = file;
  if (!PLAIN.test(p)) {
    if (/["%]/.test(p)) return null;
    const r = spawnSync(process.env.ComSpec || "cmd.exe", [`/d /s /c "for %I in ("${p}") do @echo %~sI"`], { encoding: "utf8", windowsVerbatimArguments: true, timeout: 5000 });
    p = (r.stdout || "").trim();
  }
  return PLAIN.test(p) && fs.existsSync(p) ? p.replaceAll("\\", "/") : null;
}

/** How a hook starts Node. A tool can run without Node on its PATH (opened
 * before Node was installed, or from the Dock with nvm), and then a bare
 * `node` silently claims nothing. Windows gets the full path, since its hooks
 * may run in bash, PowerShell or cmd; elsewhere PATH's own node still wins and
 * this Node's folder is the fallback. */
export function nodeCommand(dir = nodeDir()) {
  if (process.platform === "win32") return plainWindowsPath(path.join(dir, "node.exe")) || "node";
  return `PATH="$PATH":'${dir.replaceAll("'", "'\\''")}' node`;
}

/** Inspect hook registration without running code from a tool's settings. */
export function checkHooks({ scope = "user", cwd = process.cwd(), tool } = {}) {
  const t = HOOK_TARGETS[tool];
  const target = t && hookSettingsFile(scope, cwd, tool);
  if (!target || !fs.existsSync(target)) return {};
  let note;
  if (!t.plugin) {
    let cfg;
    try { cfg = readJSON(target); } catch { return { problem: "its hook settings aren't valid JSON" }; }
    const events = t.named ? cfg[t.named] : cfg.hooks;
    if (events?.enabled === false || cfg.disableAllHooks === true) return { problem: "its agent reporting hooks are disabled" };
    const registrations = Object.fromEntries(Object.entries(t.events).map(([event]) => {
      const groups = events?.[event];
      const handlers = Array.isArray(groups) ? groups.flatMap((g) => g?.hooks ?? [g]) : [];
      return [event, handlers.filter(isMemroHook)];
    }));
    const commands = Object.values(registrations).flat().map(hookCommand);
    if (!commands.length) return {};
    const missing = t.reporting.filter((event) => !registrations[event].length);
    if (missing.length) return { problem: `its agent reporting hooks are incomplete (missing ${missing.join(", ")})` };
    for (const command of new Set(commands)) {
      const exe = command.match(/^(\S+[\\/]node(?:\.exe)?) /)?.[1];
      const dir = command.match(/^PATH="\$PATH":'(.*)' node /)?.[1].replaceAll("'\\''", "'");
      if (exe && !fs.existsSync(exe)) return { problem: `its hooks can't run: no Node at ${exe}` };
      if (!exe && !onPath("node") && !(dir && fs.existsSync(path.join(dir, "node")))) return { problem: "its hooks can't run: Node isn't found" };
      if (!exe && !dir) note = "its hooks need Node on the PATH it was opened with";
    }
  } else if (!fs.readFileSync(target, "utf8").includes("export const MemroPlugin")) return {};
  if (!fs.existsSync(HOOK_FILE())) return { problem: "its hooks can't run: the hook script is gone" };
  return { configured: true, ...(note && { note }) };
}

/** Where each tool keeps its hooks and which events Memro hooks into (event →
 * matcher). The project Claude Code file is the local, uncommitted one because
 * the command names a path on this machine. Timeouts are in seconds unless
 * `msTimeouts`. OpenCode takes a plugin file instead (src/opencode-plugin.js). */
export const HOOK_TARGETS = {
  "claude-code": {
    file: (scope, cwd) => (scope === "project" ? path.join(cwd, ".claude", "settings.local.json") : path.join(home(), ".claude", "settings.json")),
    events: { SessionStart: null, PreToolUse: "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|pwsh|shell|exec_command|local_shell|terminal|shell_command|run_in_terminal|run_shell_command|mcp__memro__.*", PostToolUse: null, UserPromptSubmit: null, Notification: null, PermissionRequest: null, Stop: null, SessionEnd: null },
    reporting: ["UserPromptSubmit", "Stop", "SessionEnd"],
    // Claude Code shows its prompt while this hook waits for a remote answer (#396).
    timeouts: { PermissionRequest: 600 },
  },
  codex: {
    file: (scope, cwd) => path.join(scope === "project" ? path.join(cwd, ".codex") : codexHome(), "hooks.json"),
    // PermissionRequest observes approvals. PostToolUse also covers reads
    // and non-Memro MCP tools, so the next tool can carry inbox messages.
    events: { SessionStart: null, PreToolUse: "^apply_patch$|^Edit$|^Write$|^(?:Bash|PowerShell|pwsh|shell|exec_command|local_shell|terminal|shell_command|run_in_terminal|run_shell_command)$|^mcp__memro__", PermissionRequest: null, PostToolUse: null, UserPromptSubmit: null, Stop: null, Interrupt: null, SessionEnd: null },
    reporting: ["UserPromptSubmit", "PermissionRequest", "PostToolUse", "Stop", "SessionEnd"],
    timeouts: { SessionEnd: 3 },
  },
  "gemini-cli": {
    file: (scope, cwd) => path.join(scope === "project" ? cwd : home(), ".gemini", "settings.json"),
    events: { SessionStart: null, BeforeTool: "write_file|replace|run_shell_command", AfterTool: "run_shell_command", BeforeAgent: null, AfterAgent: null, Notification: null, SessionEnd: null },
    reporting: ["BeforeAgent", "AfterAgent", "SessionEnd"],
    msTimeouts: true,
  },
  cursor: {
    file: (scope, cwd) => path.join(scope === "project" ? cwd : home(), ".cursor", "hooks.json"),
    // Cursor runs every hook for every tool; the adapter picks what it needs.
    events: { preToolUse: null, beforeShellExecution: null, beforeSubmitPrompt: null, stop: null, sessionEnd: null },
    reporting: ["beforeSubmitPrompt", "stop", "sessionEnd"],
    flat: true,
  },
  antigravity: {
    file: (scope, cwd) => path.join(scope === "project" ? path.join(cwd, ".agents") : path.join(home(), ".gemini", "config"), "hooks.json"),
    named: "memro-coordination",
    // Antigravity lists hook objects directly under each event; the nested
    // Claude Code shape ({hooks: [...]}) fails its parser ("command hook must
    // specify 'command'"), which then loads none of the file.
    typed: true,
    events: { SessionStart: null, PreInvocation: null, PreToolUse: null, PostToolUse: null, Stop: null },
    reporting: ["PreInvocation", "Stop"],
  },
  opencode: {
    plugin: (scope, cwd) => path.join(scope === "project" ? path.join(cwd, ".opencode") : opencodeConfig(), "plugins", "memro.js"),
  },
  vscode: {
    file: (scope, cwd) => path.join(scope === "project" ? path.join(cwd, ".github") : copilotHome(), "hooks", "memro.json"),
    versioned: true,
    // PascalCase compatibility aliases use snake_case fields and Claude-style names.
    events: { SessionStart: null, UserPromptSubmit: null, PreToolUse: null, PostToolUse: null, Stop: null, SessionEnd: null },
    reporting: ["UserPromptSubmit", "Stop", "SessionEnd"],
  },
  windsurf: {
    file: () => path.join(home(), ".codeium", "windsurf", "hooks.json"),
    events: { pre_user_prompt: null, post_cascade_response: null },
    reporting: ["pre_user_prompt", "post_cascade_response"],
    shellField: process.platform === "win32" ? "powershell" : "bash",
  },
};

export const hookSettingsFile = (scope = "user", cwd = process.cwd(), tool = "claude-code") =>
  (HOOK_TARGETS[tool].plugin || HOOK_TARGETS[tool].file)(scope, cwd);

// Sibling modules shared by the hook and its on-demand local coordinator.
export const HOOK_MODULES = Object.freeze([
  "blood-download.js", "blood-release.json", "migrations.js", "memory-staleness.js",
  "agent-events.js", "status.js", "workspace.js", "conflicts.js", "plan.js", "home.js", "child.js",
  "pr-events.js", "hook-version.js", "git-guard.js", "symbols.js", "symbol-uses.js", "symbol-status.js", "symbol-conflicts.js", "contracts.js",
  "coordinator-response.js", "coordinator-discovery.js", "loopback.js", "inbox-seen.js", "message-wake.js", "remote-runner.js", "task-pickup.js", "keychain.js", "conversation-id.js", "local-search.js", "light-store.js", "coding-graph.js", "local-dashboard.js", "dashboard.html",
  "light-worker.js", "light-scan.js", "memory-secrets.js", "memory-context.js", "light-model.js", "light-search.js", "recall-budget.js", "blood-query.js", "light-vectors.js", "embedding-choices.js",
]);

// Name the owner inside the directory so two stale-lock cleaners cannot
// unlink a successor's lock. A live or unverifiable owner always wins.
function acquireInstallLock(hooks) {
  const lock = path.join(hooks, ".install.lock");
  const owner = path.join(lock, String(process.pid));
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    try {
      const [name] = fs.readdirSync(lock);
      if (installingHooks(hooks)) return null;
      if (name) fs.unlinkSync(path.join(lock, name));
      fs.rmdirSync(lock);
      fs.mkdirSync(lock, { mode: 0o700 });
    } catch { return null; } // another installer won
  }
  try {
    fs.writeFileSync(owner, "", { flag: "wx", mode: 0o600 });
  } catch (err) {
    fs.rmdirSync(lock);
    throw err;
  }
  return () => {
    fs.unlinkSync(owner);
    fs.rmdirSync(lock);
  };
}

/** Install only the shared runtime. The stamp is the commit point. */
export function installHookFiles(hooks, { automatic = false, localMCP = false, preserveBuild = false } = {}) {
  const entry = path.join(hooks, "memro-hook.mjs");
  if (automatic && !fs.existsSync(entry)) return false;
  const source = hookSource();
  const hook = expectedHookVersion(source);
  const needsInstall = () => {
    const current = readHookVersion(hooks);
    // Do not overwrite unreadable metadata that could belong to a newer CLI.
    if (current === "unknown" && fs.existsSync(path.join(hooks, "hook-version.json"))) return false;
    return shouldReplaceHook(current, hook, { allowEqual: !automatic && (!preserveBuild || current === hook) });
  };
  if (!needsInstall()) return false;
  fs.mkdirSync(hooks, { recursive: true });
  const unlock = acquireInstallLock(hooks);
  if (!unlock) return false;
  try {
    if (!needsInstall()) return false;
    // The installed coordinator imports .js modules even without an MCP client.
    const manifest = path.join(hooks, "package.json");
    if (!fs.existsSync(manifest)) writeJSON(manifest, { type: "module" });
    const files = HOOK_MODULES.map((name) => [name, fs.readFileSync(new URL(name, import.meta.url))]);
    files.push(["memro-local.mjs", fs.readFileSync(new URL("./local.js", import.meta.url))]);
    // Existing offline clients launch this copy, even after npx updates the CLI.
    // Refresh it under the same lock and version guard as the coordinator.
    if (localMCP || lstat(path.join(hooks, "memro-mcp.mjs"))?.isFile()) {
      files.push(["memro-mcp.mjs", fs.readFileSync(new URL("./mcp-local.js", import.meta.url))]);
    }
    for (const [name, data] of files) writeFileSafely(path.join(hooks, name), data);
    writeFileSafely(entry, source);
    writeJSON(path.join(hooks, "hook-version.json"), { hook });
    return true;
  } finally {
    unlock();
  }
}

/** A CLI invocation is the trusted source of an upgrade. No client discovery,
 * registration, package downloads or imports from the working directory. */
export function autoUpdateHooks() {
  try {
    const settings = readJSON(path.join(home(), ".memro", "local.json"));
    if (!hookUpdatesEnabled(settings)) return false;
    const updated = installHookFiles(path.dirname(HOOK_FILE()), { automatic: true });
    if (updated && settings.enabled && settings.pid && !settings.coordinator_hook) {
      console.warn("Memro updated its hooks. The previous coordinator may predate safe restarts. Restart it once when idle.");
    }
    return updated;
  } catch {
    // Never log local settings or filesystem error details.
    console.warn("Memro could not update the installed hooks. Will retry on the next CLI run.");
    return false;
  }
}

/** Copy the hook to ~/.memro/hooks/ and register it for the tool's coordination events. */
export function installHooks({ scope = "user", cwd = process.cwd(), tool = "claude-code", mode = "both", preserveBuild = false } = {}) {
  const flag = mode === "messages" ? "--messages-only" : mode === "coordination" ? "--no-inbox" : "";
  const t = HOOK_TARGETS[tool];
  installHookFiles(path.dirname(HOOK_FILE()), { preserveBuild });
  const target = hookSettingsFile(scope, cwd, tool);
  if (t.plugin) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const plugin = fs.readFileSync(new URL("./opencode-plugin.js", import.meta.url), "utf8");
    const exe = path.join(nodeDir(), process.platform === "win32" ? "node.exe" : "node");
    const source = flag ? plugin.replace('[HOOK, "opencode"]', '[HOOK, "opencode", "' + flag + '"]') : plugin;
    writeFileSafely(target, source.replace('const NODE = "node";', () => `const NODE = ${JSON.stringify(exe)};`));
    writeFileSafely(opencodeV2(target), fs.readFileSync(new URL("./opencode-v2-plugin.js", import.meta.url), "utf8"));
    return target;
  }
  const cfg = readJSON(target);
  if (t.flat || t.versioned) cfg.version ??= 1;
  const events = cfg[t.named ?? "hooks"] ??= {};
  const command = `${nodeCommand()} ${JSON.stringify(HOOK_FILE().split(path.sep).join("/"))} ${tool}${flag ? " " + flag : ""}`;
  for (const [event, matcher] of Object.entries(t.events)) {
    // A tool-call hook may wait up to 60 s for a held file (hook.js waitMs).
    const seconds = t.timeouts?.[event] || (/tool|shell/i.test(event) ? 90 : 10);
    const timeout = t.msTimeouts ? seconds * 1000 : seconds;
    const entry = t.shellField
      ? { [t.shellField]: command }
      : t.typed
        ? { type: "command", command, timeout }
        : t.flat
        ? { command, timeout }
        : { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command, timeout }] };
    const groups = events[event] ??= [];
    const index = groups.findIndex(isOurs);
    if (index === -1) groups.push(entry);
    else {
      // Codex ties trust to the group's position. Keep it on reconnect.
      const existing = groups[index];
      if (existing.hooks?.some((hook) => !isMemroHook(hook))) {
        const handler = existing.hooks.findIndex(isMemroHook);
        existing.hooks[handler] = entry.hooks[0];
        existing.hooks = existing.hooks.filter((hook, i) => i === handler || !isMemroHook(hook));
      } else {
        groups[index] = entry;
      }
      groups.splice(index + 1, groups.length, ...withoutMemro(groups.slice(index + 1)));
    }
  }
  writeJSON(target, cfg);
  return target;
}

/** Whether Memro's hooks are set up for a tool: a permission rule that names Memro isn't one. */
export function hasHooks({ scope = "user", cwd = process.cwd(), tool = "claude-code" } = {}) {
  const target = hookSettingsFile(scope, cwd, tool);
  if (!fs.existsSync(target)) return false;
  if (HOOK_TARGETS[tool].plugin) return true;
  return Object.values(readJSON(target)[HOOK_TARGETS[tool].named ?? "hooks"] ?? {})
    .some((groups) => Array.isArray(groups) && groups.some(isOurs));
}

/** Unregister the hooks; true if any were there. The copied script stays for other tools. */
export function removeHooks({ scope = "user", cwd = process.cwd(), tool = "claude-code" } = {}) {
  const target = hookSettingsFile(scope, cwd, tool);
  if (!fs.existsSync(target)) return false;
  if (HOOK_TARGETS[tool].plugin) {
    fs.rmSync(target);
    fs.rmSync(opencodeV2(target), { force: true });
    return true;
  }
  const cfg = readJSON(target);
  const key = HOOK_TARGETS[tool].named ?? "hooks";
  const events = cfg[key];
  let removed = false;
  for (const [event, groups] of Object.entries(events ?? {})) {
    if (!Array.isArray(groups) || !groups.some(isOurs)) continue;
    removed = true;
    events[event] = withoutMemro(groups);
    if (!events[event].length) delete events[event];
  }
  if (events && !Object.keys(events).length) delete cfg[key];
  if (removed) writeJSON(target, cfg);
  return removed;
}

// Memro's memory tools, pre-approved in Claude Code. Claude Code asks before an
// agent first uses any MCP tool, so a new user's first save stopped on a prompt:
// answered "no", or never answered in a headless run, it was silently lost. Only
// these two, which read and write the user's own memory; the coordination tools
// are approved by the hook (hook.js MEMRO_COORDINATION).
export const MEMORY_TOOLS = [`mcp__${SERVER_NAME}__remember`, `mcp__${SERVER_NAME}__recall`];

/** A permission rule that already covers `tool`: the tool itself, or the whole server. */
const coversTool = (rule, tool) => rule === tool || rule === `mcp__${SERVER_NAME}` || rule === `mcp__${SERVER_NAME}__*`;

/** Add MEMORY_TOOLS to Claude Code's permissions.allow, next to its hooks
 * (user or project-local settings). A tool the user already allows, asks for
 * or denies is left as the user set it, and a permissions block that isn't the
 * shape Claude Code documents is not touched. Returns the tools added. */
export function allowMemoryTools({ scope = "user", cwd = process.cwd() } = {}) {
  const target = hookSettingsFile(scope, cwd, "claude-code");
  const cfg = readJSON(target);
  const perms = cfg.permissions ?? {};
  if (typeof perms !== "object" || Array.isArray(perms)) return [];
  const lists = ["allow", "ask", "deny"].map((k) => perms[k] ?? []);
  if (!lists.every(Array.isArray)) return [];
  const added = MEMORY_TOOLS.filter((tool) => !lists.some((list) => list.some((rule) => coversTool(rule, tool))));
  if (!added.length) return [];
  cfg.permissions = { ...perms, allow: [...lists[0], ...added] };
  writeJSON(target, cfg);
  return added;
}

/** Take MEMORY_TOOLS out of Claude Code's permissions.allow; true if any were
 * there. Other rules, and an emptied permissions block's other keys, stay. */
export function removeMemoryTools({ scope = "user", cwd = process.cwd() } = {}) {
  const target = hookSettingsFile(scope, cwd, "claude-code");
  if (!fs.existsSync(target)) return false;
  const cfg = readJSON(target);
  const allow = cfg.permissions?.allow;
  if (!Array.isArray(allow)) return false;
  const keep = allow.filter((rule) => !MEMORY_TOOLS.includes(rule));
  if (keep.length === allow.length) return false;
  if (keep.length) cfg.permissions.allow = keep;
  else delete cfg.permissions.allow;
  if (!Object.keys(cfg.permissions).length) delete cfg.permissions;
  writeJSON(target, cfg);
  return true;
}

// --- /memro command (Claude Code) and $memro skill (Codex) --------------------------------------

export const BOARD_COMMAND_MARKER = "<!-- memro:command -->";
export const BOARD_COMMAND_CONTENT = `---
name: memro
description: Show active agents when the user asks for the Memro board.
---

${BOARD_COMMAND_MARKER}
In an interactive terminal, run \`npx memro-cli board\` to open the live board.
Without a TTY or if the board fails to open, run \`npx memro-cli agents\` for a snapshot.
Tell the user how to open the live view in their own terminal.
`;

export const BOARD_COMMAND_TARGETS = {
  "claude-code": (scope = "user", cwd = process.cwd()) =>
    path.join(scope === "project" ? path.join(cwd, ".claude") : path.join(home(), ".claude"), "commands", "memro.md"),
  codex: (scope = "user", cwd = process.cwd()) =>
    path.join(scope === "project" ? cwd : home(), ".agents", "skills", "memro", "SKILL.md"),
};

export const boardCommandFile = (scope = "user", cwd = process.cwd(), tool = "claude-code") =>
  BOARD_COMMAND_TARGETS[tool]?.(scope, cwd) ?? null;

/** Install the board shortcut for Claude Code or Codex, leaving any
 * user-written command file untouched. */
export function installBoardCommand({ scope = "user", cwd = process.cwd(), tool = "claude-code" } = {}) {
  const file = boardCommandFile(scope, cwd, tool);
  if (!file) return null;
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) return { file, status: "kept-own" };
  const before = entry ? fs.readFileSync(file, "utf8") : null;
  if (entry && !before.includes(BOARD_COMMAND_MARKER)) return { file, status: "kept-own" };
  if (before === BOARD_COMMAND_CONTENT) return { file, status: "unchanged" };
  writeFileSafely(file, BOARD_COMMAND_CONTENT);
  return { file, status: before ? "updated" : "added" };
}

/** Remove the Memro-managed `/memro` command file; true if removed. */
export function removeBoardCommand({ scope = "user", cwd = process.cwd(), tool = "claude-code" } = {}) {
  const file = boardCommandFile(scope, cwd, tool);
  if (!file || !lstat(file)?.isFile()) return false;
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes(BOARD_COMMAND_MARKER)) return false;
  fs.rmSync(file);
  return true;
}

function stdioEntry(id, stdio) {
  if (id === "opencode") return { type: "local", enabled: true, command: [stdio.command, ...stdio.args] };
  if (id === "vscode" || id === "claude-code") return { type: "stdio", ...stdio };
  if (id === "zed") return { source: "custom", ...stdio };
  return stdio;
}

// Keep the launcher after the npx cache is evicted. All its dependencies
// are Node built-ins or already shipped with the installed hooks.
export function installLocalMCP({ preserveBuild = false } = {}) {
  const hooks = path.dirname(HOOK_FILE());
  installHookFiles(hooks, { localMCP: true, preserveBuild });
  const entry = path.join(hooks, "memro-mcp.mjs");
  if (!lstat(entry)?.isFile()) throw Error("Could not install local MCP. Retry with the latest Memro CLI when hook installation finishes.");
  const dir = nodeDir();
  return { command: dir ? path.join(dir, process.platform === "win32" ? "node.exe" : "node") : process.execPath, args: [entry] };
}

export const CLIENTS = [
  claudeCode,
  codex,
  jsonClient({
    id: "cursor",
    name: "Cursor",
    aliases: [],
    file: (scope, cwd) => (scope === "project" ? path.join(cwd, ".cursor", "mcp.json") : path.join(home(), ".cursor", "mcp.json")),
    detect: (scope, cwd) => (scope === "project" ? exists(cwd, ".cursor") || exists(home(), ".cursor") : exists(home(), ".cursor")),
    entry: ({ mcpUrl, apiKey }) => ({ url: mcpUrl, headers: bearer(apiKey) }),
    // Project rules only: Cursor's user rules live in its settings, not a file.
    rules: (scope, cwd) => (scope === "project" ? path.join(cwd, ".cursor", "rules", "memro.mdc") : null),
    rulesFrontmatter: "---\ndescription: Memro long-term memory\nalwaysApply: true\n---",
  }),
  jsonClient({
    id: "antigravity",
    name: "Antigravity",
    aliases: ["agy"],
    // Workspace servers: <project>/.agents/mcp_config.json; user-wide:
    // ~/.gemini/config/mcp_config.json.
    file: (scope, cwd) => (scope === "project" ? path.join(cwd, ".agents", "mcp_config.json") : path.join(home(), ".gemini", "config", "mcp_config.json")),
    // memro-cli ≤ 0.1.5 wrote the project config here, where Antigravity never looks.
    legacyFiles: (scope, cwd) => (scope === "project" ? [path.join(cwd, ".gemini", "config", "mcp_config.json")] : []),
    detect: (scope, cwd) => (scope === "project"
      ? exists(cwd, ".gemini") || exists(cwd, ".agents") || exists(home(), ".gemini", "config") || exists(home(), ".gemini", "antigravity-ide") || exists(home(), ".gemini", "antigravity") || exists(home(), ".gemini", "antigravity-cli")
      : exists(home(), ".gemini", "config") || exists(home(), ".gemini", "antigravity-ide") || exists(home(), ".gemini", "antigravity") || exists(home(), ".gemini", "antigravity-cli")),
    entry: ({ mcpUrl, apiKey }) => ({ serverUrl: mcpUrl, headers: bearer(apiKey) }),
    rules: (scope, cwd) => (scope === "project" ? path.join(cwd, ".agents", "rules", "memro.md") : path.join(home(), ".gemini", "config", "rules", "memro.md")),
    // A rules/*.md file without a valid `trigger` is silently discarded.
    rulesFrontmatter: "---\ntrigger: always_on\n---",
  }),
  jsonClient({
    id: "opencode",
    name: "OpenCode",
    aliases: [],
    file: (scope, cwd) => (scope === "project" ? path.join(cwd, "opencode.json") : path.join(opencodeConfig(), "opencode.json")),
    detect: (scope, cwd) => (scope === "project" ? exists(cwd, "opencode.json") || fs.existsSync(opencodeConfig()) || onPath("opencode") : fs.existsSync(opencodeConfig()) || onPath("opencode")),
    key: "mcp",
    entry: ({ mcpUrl, apiKey }) => ({ type: "remote", url: mcpUrl, enabled: true, headers: bearer(apiKey) }),
    rules: (scope, cwd) => (scope === "project" ? path.join(cwd, "AGENTS.md") : path.join(opencodeConfig(), "AGENTS.md")),
  }),
  jsonClient({
    id: "gemini-cli",
    name: "Gemini CLI",
    aliases: ["gemini"],
    file: (scope, cwd) => (scope === "project" ? path.join(cwd, ".gemini", "settings.json") : path.join(home(), ".gemini", "settings.json")),
    detect: (scope, cwd) => (scope === "project" ? exists(cwd, ".gemini") || exists(home(), ".gemini", "settings.json") || onPath("gemini") : exists(home(), ".gemini", "settings.json") || onPath("gemini")),
    entry: ({ mcpUrl, apiKey }) => ({ httpUrl: mcpUrl, headers: bearer(apiKey) }),
    rules: (scope, cwd) => (scope === "project" ? path.join(cwd, "GEMINI.md") : path.join(home(), ".gemini", "GEMINI.md")),
  }),
  jsonClient({
    id: "vscode",
    name: "VS Code",
    aliases: ["code"],
    file: (scope, cwd) => (scope === "project" ? path.join(cwd, ".vscode", "mcp.json") : appSupport("Code", "User", "mcp.json")),
    detect: (scope, cwd) => (scope === "project" ? exists(cwd, ".vscode") || fs.existsSync(appSupport("Code", "User")) : fs.existsSync(appSupport("Code", "User"))),
    key: "servers",
    entry: ({ mcpUrl, apiKey }) => ({ type: "http", url: mcpUrl, headers: bearer(apiKey) }),
    // Copilot Chat reads *.instructions.md from these default locations.
    rules: (scope, cwd) => (scope === "project"
      ? path.join(cwd, ".github", "instructions", "memro.instructions.md")
      : path.join(home(), ".copilot", "instructions", "memro.instructions.md")),
    rulesFrontmatter: "---\ndescription: Memro long-term memory\napplyTo: \"**\"\n---",
  }),
  jsonClient({
    id: "windsurf",
    name: "Windsurf",
    aliases: [],
    // Windsurf reads MCP servers from one user-wide file; it has no
    // per-project MCP config.
    supportsScope: (scope) => scope === "user",
    file: () => path.join(home(), ".codeium", "windsurf", "mcp_config.json"),
    // ~/.codeium/windsurf outlives an uninstall, so it is not proof.
    detect: () => appInstalled({ mac: "Windsurf", win: "Windsurf", cmd: "windsurf", linux: ["/usr/share/windsurf", "/opt/Windsurf", "/opt/windsurf"] }),
    entry: ({ mcpUrl, apiKey }) => ({ serverUrl: mcpUrl, headers: bearer(apiKey) }),
    rules: () => path.join(home(), ".codeium", "windsurf", "memories", "global_rules.md"),
  }),
  jsonClient({
    id: "claude-desktop",
    name: "Claude Desktop",
    aliases: ["desktop"],
    supportsScope: (scope) => scope === "user",
    file: () => appSupport("Claude", "claude_desktop_config.json"),
    detect: () => fs.existsSync(appSupport("Claude")),
    rules: () => null,
    // Claude Desktop only launches local servers; mcp-remote bridges to /mcp.
    entry: ({ mcpUrl, apiKey }) => ({
      command: "npx",
      // Pinned: npx would otherwise run whatever version is published next.
      args: ["-y", `mcp-remote@${MCP_REMOTE_VERSION}`, mcpUrl, "--header", "Authorization:${MEMRO_AUTH}"],
      env: { MEMRO_AUTH: `Bearer ${apiKey}` },
    }),
  }),
  jsonClient({
    id: "zed",
    name: "Zed",
    aliases: [],
    supportsScope: (scope) => scope === "user",
    file: () => zedSettings(),
    detect: () => fs.existsSync(zedSettings()) || appInstalled({ mac: "Zed", win: "Zed", cmd: "zed", linux: ["/usr/share/zed", "/opt/Zed", "/opt/zed"] }),
    key: "context_servers",
    entry: ({ mcpUrl, apiKey }) => ({ source: "custom", url: mcpUrl, headers: bearer(apiKey) }),
    rules: () => null,
  }),
];

export function findClient(id) {
  if (!id) return undefined;
  const norm = id.toLowerCase().trim();
  return CLIENTS.find((c) => c.id === norm || c.aliases?.includes(norm));
}
