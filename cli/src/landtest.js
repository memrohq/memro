// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { onPath } from "./clients.js";
import { spawnSync } from "./child.js";

function read(mainDir, name) {
  try { return fs.readFileSync(path.join(mainDir, name), "utf8"); } catch { return ""; }
}

function hasFile(mainDir, name) {
  try { return fs.statSync(path.join(mainDir, name)).isFile(); } catch { return false; }
}

function npmTest(mainDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(mainDir, "package.json"), "utf8"));
    const command = pkg?.scripts?.test;
    if (typeof command !== "string" || !command.trim() || /no test specified/i.test(command)) return null;
    return { command: "npm test", source: "package.json" };
  } catch {
    return null;
  }
}

function detectDefaultLandTest(mainDir) {
  if (hasFile(mainDir, "package.json")) {
    const result = npmTest(mainDir);
    if (result) return result;
  }
  if (hasFile(mainDir, "go.mod")) return { command: "go test ./...", source: "go.mod" };
  if (hasFile(mainDir, "pyproject.toml")) return { command: "python -m pytest", source: "pyproject.toml" };
  if (hasFile(mainDir, "pytest.ini")) return { command: "python -m pytest", source: "pytest.ini" };
  return null;
}

/** Select the landing gate from the explicit option, repo config, or project files. */
export function landTestCommand(mainDir, explicit = "") {
  if (explicit?.trim()) return { command: explicit.trim(), source: "--test" };
  const command = read(mainDir, ".memro/land-test").split(/\r?\n/)[0].trim();
  return command ? { command, source: ".memro/land-test" } : detectDefaultLandTest(mainDir);
}

// Only the main checkout can select commands. Keep the original first line
// for tests, including when --test overrides it or it is empty.
export function landChecks(mainDir) {
  const configured = read(mainDir, ".memro/land-test").split(/\r?\n/).slice(1)
    .map((line) => line.trim().match(/^check:\s*(.+)$/)?.[1]).filter(Boolean);
  if (configured.length) return configured.map((command) => ({ command, source: ".memro/land-test" }));

  const checks = [];
  if (hasFile(mainDir, "tsconfig.json")) checks.push({ command: "tsc --noEmit", source: "tsconfig.json" });
  if (hasFile(mainDir, "go.mod")) {
    checks.push({ command: "go build ./...", source: "go.mod" }, { command: "go vet ./...", source: "go.mod" });
  }
  const pyproject = read(mainDir, "pyproject.toml");
  const pyright = hasFile(mainDir, "pyrightconfig.json") ? "pyrightconfig.json"
    : /^\s*\[tool\.pyright\]/m.test(pyproject) ? "pyproject.toml" : "";
  const mypy = ["mypy.ini", ".mypy.ini"].find((name) => hasFile(mainDir, name))
    || (/^\s*\[tool\.mypy\]/m.test(pyproject) && "pyproject.toml")
    || (/^\s*\[mypy\]/m.test(read(mainDir, "setup.cfg")) && "setup.cfg");
  if (pyright) checks.push({ command: "pyright", source: pyright });
  else if (mypy) checks.push({ command: "mypy .", source: mypy });
  return checks;
}

export function runLandChecks(mainDir, top, run = spawnSync) {
  const seconds = Number(process.env.MEMRO_LAND_CHECK_SECONDS);
  const timeout = seconds > 0 ? Math.min(Math.ceil(seconds * 1000), 120_000) : 120_000;
  const unavailable = new Set();
  for (const { command, source } of landChecks(mainDir)) {
    const options = { cwd: top, timeout, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"] };
    const [bin, ...args] = command.split(" ");
    const explicit = source === ".memro/land-test";
    if (!explicit && unavailable.has(bin)) continue;
    const npmTool = bin === "tsc" ? "typescript/bin/tsc" : bin === "pyright" ? "pyright/index.js" : "";
    const local = npmTool && [mainDir, top].map((dir) => path.join(dir, "node_modules", npmTool))
      .find((file) => fs.existsSync(file));
    // Prefer direct children. Windows npm shims require a shell, as do
    // user-provided commands. Never ask a package manager to install tools.
    const skip = () => {
      unavailable.add(bin);
      console.log(`memro land: skipping ${bin} (not installed). Install ${bin} or add a check: line in .memro/land-test.`);
    };
    // cmd.exe uses the same exit code for a missing shim and a real failure.
    if (!explicit && !local && process.platform === "win32" && npmTool && !onPath(bin)) {
      skip();
      continue;
    }
    console.log("memro land: checking with " + command + " (from " + source + ")");
    let result;
    if (explicit) result = run(command, [], { ...options, shell: true });
    else if (local) result = run(process.execPath, [local, ...args], options);
    else if (process.platform === "win32" && npmTool) result = run(command, [], { ...options, shell: true });
    else result = run(bin, args, options);
    if (!explicit && !local && result.error?.code === "ENOENT") {
      skip();
      continue;
    }
    if (result.status === 0 && !result.error) continue;
    const reason = result.error?.code === "ETIMEDOUT" ? "timed out after " + timeout / 1000 + "s"
      : result.error?.code || result.signal || "exit " + result.status;
    return { command, reason, output: [result.stdout, result.stderr].filter(Boolean).join("\n").trim() };
  }
  return null;
}
