// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { memroHome } from "./home.js";
import { onPath } from "./workspace.js";

// npx adds temporary executables to PATH. They disappear when the command ends.
export function updateHint(env = process.env, checkOnly = false) {
  const searchPath = (env.PATH || "").split(path.delimiter)
    .filter(dir => path.isAbsolute(dir) && path.basename(dir).toLowerCase() !== ".bin")
    .join(path.delimiter);
  if (onPath("memro", searchPath)) return checkOnly ? "memro update --check" : "memro update";
  return checkOnly ? "npx memro-cli@latest update --check" : "npx memro-cli@latest doctor";
}

const DAY_MS = 24 * 60 * 60 * 1000;
const LATEST_URL = "https://registry.npmjs.org/memro-cli/latest";
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function stableVersion(value) {
  return typeof value === "string" && value.length <= 50 && VERSION.test(value);
}

export const updateCacheFile = () => path.join(memroHome(), ".memro", "update-check.json");

export function readUpdateCache(file = updateCacheFile()) {
  try {
    const cache = JSON.parse(fs.readFileSync(file, "utf8"));
    return { latest: stableVersion(cache.latest) ? cache.latest : undefined, checked_at: cache.checked_at };
  } catch { return {}; }
}

export function saveUpdateCache(cache, file = updateCacheFile()) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache));
  } catch { /* read-only home: check again next time */ }
}

/** True when version a is a higher release than b (x.y.z only; prereleases are never offered). */
export function isNewer(a, b) {
  if (!stableVersion(a) || !stableVersion(b)) return false;
  const x = a.split("."), y = b.split(".");
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return BigInt(x[i]) > BigInt(y[i]);
  return false;
}

/** A one-line notice when npm has a newer memro-cli, else "". Asks npm at most
 * once a day, never offline (--offline promises nothing leaves the machine),
 * and never fails or slows a command by more than the short timeout. */
export async function updateNotice({ current, offline = false, env = process.env, isTTY = process.stderr.isTTY,
  now = Date.now(), file = updateCacheFile(), fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  if (offline || !isTTY || env.CI || env.NO_UPDATE_NOTIFIER || env.MEMRO_NO_UPDATE_CHECK === "1") return "";
  let cache = readUpdateCache(file);
  if (!(now - Number(cache.checked_at) < DAY_MS)) {
    cache = { latest: cache.latest, checked_at: now }; // a failed check waits a day too
    try {
      const res = await fetchImpl(LATEST_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      const { version } = res.ok ? await res.json() : {};
      if (stableVersion(version)) cache.latest = version;
    } catch { /* offline or slow: try again tomorrow */ }
    saveUpdateCache(cache, file);
  }
  return isNewer(cache.latest, current)
    ? `Memro ${cache.latest} is available (you have ${current}). Update: ${updateHint(env)}`
    : "";
}
