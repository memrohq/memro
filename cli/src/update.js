// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "./child.js";
import { HOOK_FILE } from "./clients.js";
import { hookUpdatesEnabled, readHookVersion, shouldReplaceHook, validHookVersion } from "./hook-version.js";
import { memroHome } from "./home.js";
import { readCredentials } from "./keychain.js";
import { readLocal } from "./local.js";
import { isNewer, readUpdateCache, saveUpdateCache, stableVersion, updateHint } from "./update-check.js";

function runtimeLines() {
  const hook = fs.existsSync(HOOK_FILE()) ? readHookVersion() : "not installed";
  const settings = readLocal() || {};
  const build = settings.coordinator_hook;
  let coordinator = "off";
  if (settings.enabled) {
    if (settings.engine === "blood") coordinator = "Blood (separate runtime)";
    else if (!settings.pid) coordinator = "starts on demand";
    else if (!validHookVersion(build)) coordinator = "version unknown";
    else {
      coordinator = build + " (last reported)";
      if (validHookVersion(hook) && shouldReplaceHook(build, hook) && hookUpdatesEnabled(settings)) {
        coordinator += " · reloads when idle";
      }
    }
  }
  return [`Hooks        ${hook}${hookUpdatesEnabled(settings) ? "" : " (automatic updates off)"}`,
    `Coordinator  ${coordinator}`];
}

function versions(current, latest, cached) {
  const release = latest ? latest + (cached ? " (last checked)" : "") : "not checked";
  const lines = [`Memro CLI    ${current}`, ...runtimeLines(), `npm latest   ${release}`];
  if (isNewer(latest, current)) lines.push(`Update available. Run ${updateHint()}.`);
  else if (cached) lines.push(`Run ${updateHint(process.env, true)} to check npm now.`);
  return lines.join("\n");
}

// npm.cmd needs a shell on Windows. Run npm's JS entry with this Node instead.
// Ignore project-local .bin entries injected by npx and use global mode so the
// current repository's .npmrc cannot redirect a global install.
function npmCommand() {
  const dirs = [path.dirname(process.execPath), ...(process.env.PATH || "").split(path.delimiter)];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir) || path.basename(dir).toLowerCase() === ".bin") continue;
    if (process.platform === "win32") {
      const script = path.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
      if (fs.existsSync(script)) return [process.execPath, script];
    } else {
      const bin = path.join(dir, "npm");
      if (fs.existsSync(bin)) return [bin];
    }
  }
  throw Error(`Could not find npm. Install Node.js with npm, then retry ${cliCommand()} update.`);
}

function runNpm(args) {
  const [file, ...prefix] = npmCommand();
  try {
    return execFileSync(file, [...prefix, ...args, "--global", "--no-update-notifier"], {
      encoding: "utf8", cwd: os.homedir(), stdio: ["ignore", "pipe", "pipe"],
      timeout: args[0] === "install" ? 120_000 : 20_000,
    }).trim();
  } catch (err) {
    // npm diagnostics may contain registry credentials or private URLs.
    if (/\b(EACCES|EPERM)\b/.test(err.stderr) && args[0] === "install") {
      throw Error(`npm denied the global install. Check your npm prefix permissions, then retry ${cliCommand()} update.`);
    }
    throw Error(`npm ${args[0]} failed. Check npm and your registry connection, then retry ${cliCommand()} update.`);
  }
}

function globalVersion(dir) {
  const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!entry) return null;
  if (entry.isSymbolicLink()) throw Error("The global memro-cli is linked. Update its source checkout instead.");
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch { /* below */ }
  if (pkg?.name !== "memro-cli" || !stableVersion(pkg.version)) {
    throw Error("Cannot verify a stable global memro-cli installation. Check npm list -g memro-cli.");
  }
  return pkg.version;
}

function refreshRuntime(dir, version) {
  if (!fs.existsSync(HOOK_FILE()) || !hookUpdatesEnabled(readLocal())) return;
  const needsUpgrade = () => shouldReplaceHook(readHookVersion(), version);
  if (!needsUpgrade()) return;
  // The running CLI may still have the previous package in Node's module
  // cache. Only the verified installation can supply the new runtime files.
  try {
    execFileSync(process.execPath, [path.join(dir, "src", "update-runtime.js")], {
      env: { ...process.env, MEMRO_HOME: memroHome() },
      stdio: ["ignore", "ignore", "inherit"], timeout: 30_000,
    });
  } catch { /* verify the stamp even if another installer won the lock */ }
  if (needsUpgrade()) {
    throw Error(`The global CLI is installed, but the hooks could not be upgraded. Check the hook installation and retry ${cliCommand()} update.`);
  }
}

export function updateCommand(argv, current, { npm = runNpm, out = console.log } = {}) {
  const usage = `Usage: ${cliCommand()} update [--check] [--yes]`;
  const [command, ...flags] = argv;
  if (command !== "update") {
    if (flags.length) throw Error(`Usage: ${cliCommand()} --version`);
    return out(versions(current, readUpdateCache().latest, true));
  }
  if (flags.includes("--help") || flags.includes("-h")) {
    return out(usage + "\nInstall the latest stable global CLI and refresh existing hooks.\n" +
      "--check  Check npm without installing anything.\n--yes    Allow npm access in offline mode.");
  }
  if (flags.some(f => !["--check", "--yes", "-y"].includes(f))) throw Error(usage);
  const check = flags.includes("--check");
  const creds = readCredentials(path.join(memroHome(), ".memro", "credentials.json"), false);
  if ((creds?.mode === "local" || creds?.local_stack) && !flags.includes("--yes") && !flags.includes("-y")) {
    throw Error(`Offline mode. To allow npm access, run ${cliCommand()} update${check ? " --check" : ""} --yes.`);
  }
  const root = npm(["root"]);
  if (!path.isAbsolute(root) || /[\r\n]/.test(root)) throw Error("Cannot determine npm's global package directory.");
  const dir = path.join(root, "memro-cli");
  const installed = globalVersion(dir);
  const response = npm(["view", "memro-cli@latest", "version", "--json", "--prefer-online", "--fetch-retries=1"]);
  let latest;
  try { latest = JSON.parse(response); } catch { /* below */ }
  if (!stableVersion(latest)) throw Error("npm did not return a stable memro-cli release.");
  saveUpdateCache({ latest, checked_at: Date.now() });
  if (check) {
    out(versions(current, latest, false));
    if (installed !== current) out(`Global CLI   ${installed || "not installed"}`);
    return;
  }
  if (isNewer(current, latest) || isNewer(installed, latest)) {
    out(`npm latest is ${latest}. Keeping the newer CLI. No changes made to the installation.`);
    return;
  }
  if (installed !== latest) {
    out(`Installing memro-cli ${latest} globally…`);
    npm(["install", `memro-cli@${latest}`, "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-online"]);
    if (globalVersion(dir) !== latest) throw Error("Could not verify the updated global CLI. Check npm list -g memro-cli.");
  }
  refreshRuntime(dir, latest);
  out([`Global CLI   ${latest} (${installed === latest ? "up to date" : installed ? "updated from " + installed : "installed"})`,
    ...runtimeLines()].join("\n"));
  return dir;
}

// Finishing setup is not permission to install a package. Even --yes only
// answers setup questions. Keep npm completely idle until a separate opt-in.
export async function offerShortCommand(current, { interactive, choose, npm = runNpm, out = console.log }) {
  if (cliCommand() === "memro") return;
  const hint = "For the short command: npm install -g memro-cli";
  const answer = interactive && await choose([
    { label: "Keep using npx", value: "skip" },
    { label: "Install memro globally", value: "install", hint: "Connects to npm and installs memro-cli for this Node.js installation." },
  ], { title: "Install the short memro command from npm?" });
  if (answer?.value !== "install") return out(hint);

  try {
    const dir = updateCommand(["update", "--yes"], current, { npm, out });
    if (cliCommand() === "memro") return out("Ready. Try memro agents or memro board.");
    if (dir) {
      const prefix = path.dirname(path.dirname(dir));
      const bin = process.platform === "win32" ? prefix : path.join(prefix, "bin");
      out(`memro is not on PATH. Check that ${bin} is on PATH and reopen your terminal.`);
    }
  } catch (err) {
    out(`Setup is complete. Could not enable the short command. ${err.message}`);
  }
  out("You can keep using npx memro-cli.");
}
