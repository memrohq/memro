// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// The Memro API key in the OS keychain instead of ~/.memro/credentials.json
// (#284): macOS Keychain through `security`, Linux Secret Service through
// `secret-tool`. Windows, and machines without either, keep the 0600 file.
// The key never goes on a command line, where other processes could read it.
import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import { execFileSync } from "./child.js";

const SERVICE = "memro";
export const KEYCHAIN = "keychain";

// Tests run real CLI and hook processes; they must never touch the
// developer's keychain. MEMRO_KEYCHAIN=off|on overrides the default.
function enabled(env) {
  if (env.MEMRO_KEYCHAIN === "off") return false;
  return env.MEMRO_KEYCHAIN === "on" || !env.NODE_TEST_CONTEXT;
}

function backend(platform, run) {
  if (platform === "darwin") return "security";
  if (platform !== "linux") return null;
  try { run("secret-tool", ["--version"], { stdio: "ignore", timeout: 2000 }); return "secret-tool"; } catch { return null; }
}

/** The keychain on this machine: { get, set, remove }, or null to use the file. */
export function keychain({ platform = process.platform, env = process.env, run = execFileSync } = {}) {
  if (!enabled(env)) return null;
  const tool = backend(platform, run);
  if (!tool) return null;
  const opts = { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], timeout: 5000, windowsHide: true };
  if (tool === "security") {
    return {
      get: (account) => run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"], opts).trim(),
      // `security -i` reads the command from stdin, keeping the key out of argv.
      set: (account, key) => run("security", ["-i"], { ...opts, input: `add-generic-password -U -s ${SERVICE} -a "${account}" -w "${key}"\n` }),
      remove: (account) => run("security", ["delete-generic-password", "-s", SERVICE, "-a", account], opts),
    };
  }
  return {
    get: (account) => run("secret-tool", ["lookup", "service", SERVICE, "account", account], opts).trim(),
    set: (account, key) => run("secret-tool", ["store", "--label=Memro API key", "service", SERVICE, "account", account], { ...opts, input: key }),
    remove: (account) => run("secret-tool", ["clear", "service", SERVICE, "account", account], opts),
  };
}

const account = (creds) => String(creds.api_url || "https://api.memro.co").replace(/\/+$/, "");
// Only plain key characters, so the stdin command above can't be broken out of.
const plainKey = (key) => typeof key === "string" && /^[\w.-]{8,512}$/.test(key);
const plainAccount = (name) => /^https?:\/\/[\w.:\/-]+$/.test(name);

/** credentials.json with its key filled in from the keychain when stored there. */
// kc is looked up only when the key is in the keychain: on Linux finding it runs a process.
export function readCredentials(file, kc) {
  let creds;
  try { creds = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  if (!creds.api_key && creds.api_key_store === KEYCHAIN && (kc ??= keychain())) {
    try { creds.api_key = kc.get(account(creds)) || undefined; } catch { /* locked or removed: not signed in */ }
  }
  return creds;
}

function writeFile(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** Save credentials, moving the key into the keychain when there is one. */
export function writeCredentials(file, creds, kc = keychain()) {
  const { api_key: key, api_key_store: _, ...rest } = creds;
  const name = account(creds);
  if (kc && plainKey(key) && plainAccount(name)) {
    try {
      kc.set(name, key);
      if (kc.get(name) === key) return writeFile(file, { ...rest, api_key_store: KEYCHAIN });
    } catch { /* fall back to the file */ }
  }
  writeFile(file, creds);
}

/** Forget the key, from the keychain too. */
export function removeCredentials(file, kc) {
  const creds = readCredentials(file, false);
  if (creds?.api_key_store === KEYCHAIN && (kc ??= keychain())) {
    try { kc.remove(account(creds)); } catch { /* already gone */ }
  }
  fs.rmSync(file, { force: true });
}

const trimmed = (url) => String(url).replace(/\/+$/, "");
export const sameAPI = (a, b) => trimmed(a) === trimmed(b);

/** The server and key for the hooks and the coordinator: $MEMRO_API_KEY / $MEMRO_API_URL,
 * else what `memro connect` saved. A saved key only goes to the server it was made for. */
export function accountConfig(creds, env = process.env) {
  const saved = trimmed(creds?.api_url || "https://api.memro.co");
  const api = trimmed(env.MEMRO_API_URL || saved);
  const apiKey = env.MEMRO_API_KEY || (sameAPI(api, saved) ? creds?.api_key : "");
  return apiKey ? { api, apiKey } : null;
}

/** Where the saved key lives, for `memro doctor`. */
export function keyStorage(file, kc = keychain()) {
  const creds = readCredentials(file, false);
  if (!creds) return "none";
  if (creds.api_key_store === KEYCHAIN) return KEYCHAIN;
  return creds.api_key ? (kc ? `file (run \`${cliCommand()} connect\` to move it to the keychain)` : "file") : "none";
}
