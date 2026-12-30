// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

// Point every client at a throwaway home before loading the module.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-cli-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.APPDATA = path.join(HOME, "AppData");
process.env.XDG_CONFIG_HOME = path.join(HOME, ".config");
process.env.CODEX_HOME = path.join(HOME, ".codex");
process.env.MEMRO_NO_CLAUDE_CLI = "1";

const { BOARD_COMMAND_CONTENT, BOARD_COMMAND_MARKER, CLIENTS, MCP_REMOTE_VERSION, MEMORY_TOOLS, allowMemoryTools, boardCommandFile, findClient, hookSettingsFile, installBoardCommand, installHooks, removeBoardCommand, removeHooks, removeMemoryTools, stripCodexServer, withSession } = await import("../src/clients.js");
const conn = { mcpUrl: "https://mcp.memro.co/mcp", apiKey: "memro_sk_test" };

beforeEach(() => {
  for (const f of fs.readdirSync(HOME)) fs.rmSync(path.join(HOME, f), { recursive: true, force: true });
});

test("every client adds and removes Memro without touching other servers", () => {
  for (const c of CLIENTS) {
    if (c.id === "codex") continue;
    const file = c.file();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const SERVER_KEYS = { opencode: "mcp", vscode: "servers", zed: "context_servers" };
    const key = SERVER_KEYS[c.id] || "mcpServers";
    fs.writeFileSync(file, JSON.stringify({ theme: "dark", [key]: { other: { url: "x" } } }));
    c.add(conn);
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(cfg.theme, "dark", c.id);
    assert.deepEqual(cfg[key].other, { url: "x" }, c.id);
    assert.ok(JSON.stringify(cfg[key].memro).includes("memro_sk_test"), c.id);
    assert.ok(fs.existsSync(`${file}.memro-backup`), `${c.id} backup`);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${c.id} mode`);
    assert.equal(c.remove(), true, c.id);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))[key].memro, undefined, c.id);
  }
});

test("client entries use each tool's format", () => {
  const entry = (id) => {
    const c = findClient(id);
    c.add(conn);
    const cfg = JSON.parse(fs.readFileSync(c.file(), "utf8"));
    return (cfg.mcpServers || cfg.servers || cfg.mcp || cfg.context_servers).memro;
  };
  assert.deepEqual(entry("claude-code"), { type: "http", url: conn.mcpUrl, headers: { Authorization: "Bearer memro_sk_test" } });
  assert.equal(entry("antigravity").serverUrl, conn.mcpUrl);
  assert.equal(entry("windsurf").serverUrl, conn.mcpUrl);
  assert.equal(entry("gemini-cli").httpUrl, conn.mcpUrl);
  assert.equal(entry("opencode").type, "remote");
  assert.equal(entry("vscode").type, "http");
  assert.equal(entry("cursor").url, conn.mcpUrl);
  assert.equal(entry("claude-desktop").command, "npx");
  assert.deepEqual(entry("zed"), { source: "custom", url: conn.mcpUrl, headers: { Authorization: "Bearer memro_sk_test" } });
});

test("codex config.toml keeps other settings and replaces an old Memro block", () => {
  const c = findClient("codex");
  fs.mkdirSync(path.dirname(c.file()), { recursive: true });
  fs.writeFileSync(c.file(), 'model = "o4"\n\n[mcp_servers.memro]\nurl = "old"\n\n[mcp_servers.memro.env]\nA = "1"\n\n[mcp_servers.other]\ncommand = "x"\n');
  c.add(conn);
  const text = fs.readFileSync(c.file(), "utf8");
  assert.match(text, /model = "o4"/);
  assert.match(text, /\[mcp_servers\.other\]\ncommand = "x"/);
  assert.doesNotMatch(text, /old|A = "1"/);
  assert.equal(text.match(/\[mcp_servers\.memro\]/g).length, 1);
  assert.match(text, /http_headers = \{ Authorization = "Bearer memro_sk_test" \}/);
  assert.equal(c.remove(), true);
  assert.doesNotMatch(fs.readFileSync(c.file(), "utf8"), /memro/);
});

test("stripCodexServer leaves unrelated tables alone", () => {
  assert.equal(stripCodexServer('[a]\nx = 1\n[mcp_servers.memro]\nurl = "u"\n[b]\ny = 2'), "[a]\nx = 1\n[b]\ny = 2");
});

test("JSONC configs are refused rather than overwritten", () => {
  const c = findClient("opencode");
  fs.mkdirSync(path.dirname(c.file()), { recursive: true });
  fs.writeFileSync(c.file(), '{ // comment\n "mcp": {} }');
  assert.throws(() => c.add(conn), /not plain JSON/);
  assert.match(fs.readFileSync(c.file(), "utf8"), /comment/);
});

test("detection only reports installed tools", (t) => {
  // Tools found on PATH count as installed: this machine's own must not leak in.
  const PATH = process.env.PATH;
  process.env.PATH = "";
  t.after(() => { process.env.PATH = PATH; });
  assert.deepEqual(CLIENTS.filter((c) => c.detect()).map((c) => c.id), []);
  fs.mkdirSync(path.join(HOME, ".cursor"));
  fs.mkdirSync(path.join(HOME, ".gemini", "config"), { recursive: true });
  assert.deepEqual(CLIENTS.filter((c) => c.detect()).map((c) => c.id).sort(), ["antigravity", "cursor"]);
});

test("writes replace the file in one step and leave no temporary files", () => {
  const c = findClient("cursor");
  c.add(conn);
  const dir = path.dirname(c.file());
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes("memro-tmp")), []);
});

test("Claude Desktop runs a pinned mcp-remote", () => {
  const c = findClient("claude-desktop");
  c.add(conn);
  const { args } = JSON.parse(fs.readFileSync(c.file(), "utf8")).mcpServers.memro;
  assert.equal(args[1], `mcp-remote@${MCP_REMOTE_VERSION}`);
  assert.ok(!JSON.stringify(args).includes("memro_sk_"), "key stays out of argv");
});

test("API URLs must use https unless they point at this machine", async () => {
  const { checkURL } = await import("../src/cli.js");
  assert.equal(checkURL("https://api.memro.co", "API"), "https://api.memro.co");
  assert.equal(checkURL("http://localhost:8081", "API"), "http://localhost:8081");
  assert.equal(checkURL("http://127.0.0.1:8081", "API"), "http://127.0.0.1:8081");
  assert.throws(() => checkURL("http://memro.example.com", "API"), /https/);
  assert.throws(() => checkURL("http://localhost.evil.com", "API"), /https/);
  assert.throws(() => checkURL("not a url", "API"), /Invalid/);
});

// Regression: a leftover ~/.codeium/windsurf (Windsurf uninstalled, or
// created by another tool) made Windsurf look installed.
test("Windsurf counts as installed only when the app or its command exists", () => {
  const windsurf = findClient("windsurf");
  fs.mkdirSync(path.join(HOME, ".codeium", "windsurf"), { recursive: true });
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = path.join(HOME, "bin");
    assert.equal(windsurf.detect(), false, "settings folder alone is not an install");
    fs.mkdirSync(path.join(HOME, "bin"));
    const exe = path.join(HOME, "bin", process.platform === "win32" ? "windsurf.EXE" : "windsurf");
    fs.writeFileSync(exe, "", { mode: 0o755 });
    assert.equal(windsurf.detect(), true, "windsurf command on PATH");
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(windsurf.supportsScope("project"), false, "Windsurf has no per-project MCP config");
});

test("Zed adds and removes context_servers.memro and detects settings or binary", () => {
  const zed = findClient("zed");
  assert.equal(zed.supportsScope("user"), true);
  assert.equal(zed.supportsScope("project"), false, "Zed settings.json is user-level");

  const savedPath = process.env.PATH;
  try {
    process.env.PATH = path.join(HOME, "bin");
    assert.equal(zed.detect(), false);

    zed.add(conn);
    const cfg = JSON.parse(fs.readFileSync(zed.file(), "utf8"));
    assert.deepEqual(cfg.context_servers.memro, {
      source: "custom",
      url: conn.mcpUrl,
      headers: { Authorization: "Bearer memro_sk_test" },
    });
    assert.equal(zed.detect(), true, "existing settings.json detects Zed");

    assert.equal(zed.remove(), true);
    const afterRemove = JSON.parse(fs.readFileSync(zed.file(), "utf8"));
    assert.equal(afterRemove.context_servers.memro, undefined);
    assert.equal(zed.remove(), false);

    fs.rmSync(zed.file());
    assert.equal(zed.detect(), false);
    fs.mkdirSync(path.join(HOME, "bin"));
    const exe = path.join(HOME, "bin", process.platform === "win32" ? "zed.EXE" : "zed");
    fs.writeFileSync(exe, "", { mode: 0o755 });
    assert.equal(zed.detect(), true, "zed command on PATH");
  } finally {
    process.env.PATH = savedPath;
  }
});

test("each tool's MCP URL carries its own coordination session and the developer tool set", () => {
  assert.equal(withSession("https://mcp.memro.co/mcp", "antigravity"), "https://mcp.memro.co/mcp?session_id=antigravity&tools=developer");
  assert.equal(withSession("http://127.0.0.1:8080/mcp?x=1", "claude-code"), "http://127.0.0.1:8080/mcp?x=1&session_id=claude-code&tools=developer");
  // A session or tool set the user set by hand is kept.
  assert.equal(withSession("https://mcp.memro.co/mcp?session_id=mine&tools=full", "cursor"), "https://mcp.memro.co/mcp?session_id=mine&tools=full");
  findClient("antigravity").add({ ...conn, mcpUrl: withSession(conn.mcpUrl, "antigravity") });
  const cfg = JSON.parse(fs.readFileSync(findClient("antigravity").file(), "utf8"));
  assert.equal(cfg.mcpServers.memro.serverUrl, "https://mcp.memro.co/mcp?session_id=antigravity&tools=developer");
});

// --- Pre-approved memory tools (Claude Code permissions.allow) -------------------

const settings = (scope = "user", cwd = HOME) => hookSettingsFile(scope, cwd, "claude-code");
const writeSettings = (obj, file = settings()) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2));
};
const readSettings = (file = settings()) => JSON.parse(fs.readFileSync(file, "utf8"));

test("memory tools: with no settings file, both are allowed and nothing else is written", () => {
  assert.deepEqual(MEMORY_TOOLS, ["mcp__memro__remember", "mcp__memro__recall"]);
  assert.deepEqual(allowMemoryTools(), MEMORY_TOOLS);
  assert.deepEqual(readSettings(), { permissions: { allow: MEMORY_TOOLS } });
});

test("memory tools: the user's settings, rules and hooks stay as they were, in order", () => {
  const before = {
    model: "opus",
    permissions: { allow: ["Bash(npm test:*)", "Read"], deny: ["Bash(rm -rf:*)"], defaultMode: "acceptEdits" },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
  };
  writeSettings(before);
  allowMemoryTools();
  const after = readSettings();
  assert.deepEqual(after.permissions.allow, ["Bash(npm test:*)", "Read", ...MEMORY_TOOLS]);
  assert.deepEqual({ ...after, permissions: { ...after.permissions, allow: before.permissions.allow } }, before);
});

test("memory tools: running connect again adds nothing and leaves the file alone", () => {
  allowMemoryTools();
  const text = fs.readFileSync(settings(), "utf8");
  const mtime = fs.statSync(settings()).mtimeMs;
  assert.deepEqual(allowMemoryTools(), []);
  assert.equal(fs.readFileSync(settings(), "utf8"), text);
  assert.equal(fs.statSync(settings()).mtimeMs, mtime);
});

test("memory tools: a tool the user denies or wants to be asked about is left as they set it", () => {
  writeSettings({ permissions: { deny: ["mcp__memro__remember"], ask: ["mcp__memro__recall"] } });
  assert.deepEqual(allowMemoryTools(), []);
  assert.deepEqual(readSettings(), { permissions: { deny: ["mcp__memro__remember"], ask: ["mcp__memro__recall"] } });

  writeSettings({ permissions: { deny: ["mcp__memro__remember"] } });
  assert.deepEqual(allowMemoryTools(), ["mcp__memro__recall"]);
  assert.deepEqual(readSettings().permissions, { deny: ["mcp__memro__remember"], allow: ["mcp__memro__recall"] });
});

test("memory tools: a rule for the whole Memro server already covers them", () => {
  for (const rules of [{ allow: ["mcp__memro"] }, { allow: ["mcp__memro__*"] }, { deny: ["mcp__memro"] }]) {
    writeSettings({ permissions: rules });
    assert.deepEqual(allowMemoryTools(), [], JSON.stringify(rules));
    assert.deepEqual(readSettings(), { permissions: rules });
  }
});

test("memory tools: another server's tools of the same name don't count", () => {
  writeSettings({ permissions: { allow: ["mcp__other__remember", "mcp__memro_old__recall"] } });
  assert.deepEqual(allowMemoryTools(), MEMORY_TOOLS);
});

test("memory tools: a permissions block in an unexpected shape is not touched", () => {
  for (const permissions of [["mcp__memro__remember"], "allow all", { allow: "mcp__memro__remember" }, { deny: { x: 1 } }]) {
    writeSettings({ permissions });
    assert.deepEqual(allowMemoryTools(), [], JSON.stringify(permissions));
    assert.deepEqual(readSettings(), { permissions });
    assert.equal(removeMemoryTools(), false, JSON.stringify(permissions));
  }
});

test("memory tools: settings with comments are refused, not rewritten", () => {
  const jsonc = '{\n  // mine\n  "model": "opus"\n}\n';
  writeSettings(jsonc);
  assert.throws(() => allowMemoryTools(), /not plain JSON/);
  assert.equal(fs.readFileSync(settings(), "utf8"), jsonc);
});

test("memory tools: project scope uses the project's local settings, not the user's", () => {
  const project = path.join(HOME, "work", "shop");
  fs.mkdirSync(project, { recursive: true });
  allowMemoryTools({ scope: "project", cwd: project });
  assert.equal(settings("project", project), path.join(project, ".claude", "settings.local.json"));
  assert.deepEqual(readSettings(settings("project", project)).permissions.allow, MEMORY_TOOLS);
  assert.equal(fs.existsSync(settings()), false);
});

test("memory tools: disconnect removes only Memro's entries, and connect + disconnect leaves the file as it was", () => {
  const before = { model: "opus", permissions: { allow: ["Read"], deny: ["Bash(rm -rf:*)"] } };
  writeSettings(before);
  allowMemoryTools();
  assert.equal(removeMemoryTools(), true);
  assert.deepEqual(readSettings(), before);
  assert.equal(removeMemoryTools(), false);

  // Settings that had no permissions block get none back.
  writeSettings({ model: "opus" });
  allowMemoryTools();
  removeMemoryTools();
  assert.deepEqual(readSettings(), { model: "opus" });
  // Nothing to remove when there is no settings file at all.
  fs.rmSync(settings());
  assert.equal(removeMemoryTools(), false);
  assert.equal(fs.existsSync(settings()), false);
});

test("memory tools and edit hooks share the file without undoing each other", () => {
  installHooks();
  allowMemoryTools();
  const both = readSettings();
  assert.ok(both.hooks.PreToolUse.length && both.permissions.allow.length);
  // No matcher: every tool call reaches the hook, so the apps show each step.
  assert.deepEqual(both.hooks.PostToolUse.map((group) => group.matcher), [undefined]);
  assert.equal(removeHooks(), true);
  assert.deepEqual(readSettings().permissions.allow, MEMORY_TOOLS, "removing hooks kept the permissions");
  assert.equal(readSettings().hooks?.PostToolUse, undefined, "removing hooks removed the post-tool registration");
  installHooks();
  assert.equal(removeMemoryTools(), true);
  assert.ok(readSettings().hooks.PreToolUse.length, "removing permissions kept the hooks");
  assert.equal(readSettings().permissions, undefined);
});

test("Codex registers and removes edit and Bash post-tool hooks", () => {
  const file = installHooks({ tool: "codex" });
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(settings.hooks.PostToolUse.map((group) => group.matcher), [undefined], "all tools deliver messages");
  assert.deepEqual(settings.hooks.PermissionRequest.map((group) => group.matcher), [undefined]);
  assert.equal(removeHooks({ tool: "codex" }), true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).hooks?.PostToolUse, undefined);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).hooks?.PermissionRequest, undefined);
});

test("/memro command: installs and removes for Claude Code and Codex in user and project scope", () => {
  const project = path.join(HOME, "work", "app");
  fs.mkdirSync(project, { recursive: true });

  assert.equal(boardCommandFile("user", project, "cursor"), null);

  for (const [tool, userFile, projectFile] of [
    ["claude-code", path.join(HOME, ".claude", "commands", "memro.md"), path.join(project, ".claude", "commands", "memro.md")],
    ["codex", path.join(HOME, ".agents", "skills", "memro", "SKILL.md"), path.join(project, ".agents", "skills", "memro", "SKILL.md")],
  ]) {
    assert.equal(boardCommandFile("user", project, tool), userFile);
    assert.equal(boardCommandFile("project", project, tool), projectFile);

    const added = installBoardCommand({ scope: "user", cwd: project, tool });
    assert.deepEqual(added, { file: userFile, status: "added" });
    const body = fs.readFileSync(userFile, "utf8");
    assert.ok(body.includes("npx memro-cli board"), tool);
    assert.ok(body.includes("npx memro-cli agents"), tool);
    assert.ok(body.includes(BOARD_COMMAND_MARKER), tool);
    if (tool === "codex") assert.match(body, /^---\nname: memro\ndescription: .+\n---/);

    assert.deepEqual(installBoardCommand({ scope: "user", cwd: project, tool }), { file: userFile, status: "unchanged" });

    // An older Memro-managed command file is updated in place.
    fs.writeFileSync(userFile, `${BOARD_COMMAND_MARKER}\nold\n`);
    assert.deepEqual(installBoardCommand({ scope: "user", cwd: project, tool }), { file: userFile, status: "updated" });
    assert.equal(fs.readFileSync(userFile, "utf8"), BOARD_COMMAND_CONTENT);

    // Project scope writes to the project directory.
    assert.deepEqual(installBoardCommand({ scope: "project", cwd: project, tool }), { file: projectFile, status: "added" });
    assert.equal(fs.existsSync(projectFile), true);

    assert.equal(removeBoardCommand({ scope: "user", cwd: project, tool }), true);
    assert.equal(fs.existsSync(userFile), false);
    assert.equal(removeBoardCommand({ scope: "user", cwd: project, tool }), false);
    assert.equal(removeBoardCommand({ scope: "project", cwd: project, tool }), true);
    assert.equal(fs.existsSync(projectFile), false);
  }
});

test("/memro command: leaves a user-written command file untouched", () => {
  const file = boardCommandFile("user", HOME, "claude-code");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "My custom /memro prompt\n");

  assert.deepEqual(installBoardCommand({ scope: "user", cwd: HOME, tool: "claude-code" }), { file, status: "kept-own" });
  assert.equal(fs.readFileSync(file, "utf8"), "My custom /memro prompt\n");
  assert.equal(removeBoardCommand({ scope: "user", cwd: HOME, tool: "claude-code" }), false);
  assert.equal(fs.readFileSync(file, "utf8"), "My custom /memro prompt\n");
  fs.writeFileSync(file, "");
  assert.equal(installBoardCommand({ scope: "user", cwd: HOME, tool: "claude-code" }).status, "kept-own");
  assert.equal(removeBoardCommand({ scope: "user", cwd: HOME, tool: "claude-code" }), false);
  assert.equal(fs.readFileSync(file, "utf8"), "");
});
