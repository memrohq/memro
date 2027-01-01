// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { memroHome } from "./home.js";

// Install identical bytes from LF and CRLF checkouts, including Git for Windows.
export const hookSource = () => fs.readFileSync(new URL("./hook.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** The CLI's expected build, independent of what this machine has installed. */
export function expectedHookVersion(source = hookSource()) {
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return version + "+" + createHash("sha256").update(source).digest("hex").slice(0, 12);
}

export function validHookVersion(hook) {
  return typeof hook === "string" && hook.length <= 100 &&
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?\+[a-f0-9]{12}$/.test(hook);
}

/** Read only the small install stamp. Never send arbitrary file contents. */
export function readHookVersion(hooks = path.join(memroHome(), ".memro", "hooks")) {
  try {
    const file = path.join(hooks, "hook-version.json");
    const { hook } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (validHookVersion(hook)) return hook;
  } catch { /* older or incomplete installation */ }
  return "unknown";
}

// A crashed installer must not block new coordinators, even if it died just
// after writing the stamp. Signal 0 only checks whether the owner still exists.
export function installingHooks(hooks) {
  const lock = path.join(hooks, ".install.lock");
  if (!fs.existsSync(lock)) return false;
  try {
    const [name] = fs.readdirSync(lock);
    if (!name) return Date.now() - fs.statSync(lock).mtimeMs < 30_000;
    if (!/^[1-9]\d*$/.test(name)) return true;
    process.kill(Number(name), 0);
    return true;
  } catch (err) { return err.code !== "ESRCH" && err.code !== "ENOENT"; }
}

export function hookUpdatesEnabled(settings) {
  return process.env.MEMRO_AUTO_UPDATE !== "0" && process.env.MEMRO_DISABLE_AUTO_UPDATE !== "1"
    && settings?.auto_update_hooks !== false;
}

// Automatic installs and coordinator restarts require higher SemVer precedence.
// Only explicit installation can refresh an equal version. Build metadata
// (including the hook digest) never establishes which build is newer.
export function shouldReplaceHook(installed, desired, { allowEqual = false } = {}) {
  if (desired === "unknown") return false;
  if (installed === desired) return allowEqual;
  if (installed === "unknown") return true;
  const parse = (value) => value.split("+")[0].match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/);
  const old = parse(installed), next = parse(desired);
  if (!old || !next) return false;
  for (let i = 1; i <= 3; i++) {
    if (old[i] !== next[i]) return BigInt(next[i]) > BigInt(old[i]);
  }
  if (old[4] === next[4]) return allowEqual;
  if (!old[4] || !next[4]) return !next[4];
  const a = old[4].split("."), b = next[4].split(".");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    if (!a[i] || !b[i]) return !a[i];
    const numeric = (s) => /^\d+$/.test(s);
    if (numeric(a[i]) !== numeric(b[i])) return numeric(a[i]);
    return numeric(a[i]) ? BigInt(b[i]) > BigInt(a[i]) : b[i] > a[i];
  }
  return allowEqual;
}
