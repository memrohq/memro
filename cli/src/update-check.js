// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { memroHome } from "./home.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const LATEST_URL = "https://registry.npmjs.org/memro-cli/latest";
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

export const updateCacheFile = () => path.join(memroHome(), ".memro", "update-check.json");

/** True when version a is a higher release than b (x.y.z only; prereleases are never offered). */
export function isNewer(a, b) {
  const x = VERSION.exec(String(a)), y = VERSION.exec(String(b));
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

/** A one-line notice when npm has a newer memro-cli, else "". Asks npm at most
 * once a day, never offline (--offline promises nothing leaves the machine),
 * and never fails or slows a command by more than the short timeout. */
export async function updateNotice({ current, offline = false, env = process.env, isTTY = process.stderr.isTTY,
  now = Date.now(), file = updateCacheFile(), fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  if (offline || !isTTY || env.CI || env.NO_UPDATE_NOTIFIER || env.MEMRO_NO_UPDATE_CHECK === "1") return "";
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first run */ }
  if (!(now - Number(cache.checked_at) < DAY_MS)) {
    cache = { latest: cache.latest, checked_at: now }; // a failed check waits a day too
    try {
      const res = await fetchImpl(LATEST_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      const { version } = res.ok ? await res.json() : {};
      if (VERSION.test(version || "")) cache.latest = version;
    } catch { /* offline or slow: try again tomorrow */ }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(cache));
    } catch { /* read-only home: check again next time */ }
  }
  return isNewer(cache.latest, current)
    ? `Memro ${cache.latest} is available (you have ${current}). Update: npx memro-cli@latest doctor`
    : "";
}
