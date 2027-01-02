// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { bloodAsset, installBlood, verifiedBinary } from "./blood-download.js";
import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { execFileSync } from "./child.js";
import { installHookFiles, tempPath, writeFileSafely } from "./clients.js";
import { acquireWriter, openLightStore, sqliteAvailable } from "./light-store.js";
import { savedSearch } from "./light-search.js";
import { DEFAULT_PORT, fastBinary, localFile, memoryFile, readLocal, startFast } from "./local.js";

export function requireFast(platform = process.platform, arch = process.arch) {
  const asset = bloodAsset(platform, arch);
  if (!sqliteAvailable()) throw Error("Fast mode requires node:sqlite to verify the backup. Update Node first.");
  const exe = fastBinary();
  if (!verifiedBinary(exe, asset)) throw Error("Blood coordinator missing or incompatible. Use memro local on for Node.");
  try {
    const version = execFileSync(exe, ["--version"], { encoding: "utf8", timeout: 5000, env: { SystemRoot: process.env.SystemRoot } });
    if (version.trim() === "memro-blood 1") return;
  } catch { /* actionable installation error below */ }
  throw Error("Blood coordinator missing or incompatible. Install the experimental memro-blood binary at " + exe + " or use memro local on.");
}

function verify(db) {
  const rows = db.prepare("PRAGMA integrity_check").all();
  if (rows.length !== 1 || rows[0].integrity_check !== "ok") throw Error("SQLite integrity check failed. Fast mode refused.");
  const hash = createHash("sha256");
  for (const query of ["SELECT seq,hex(record),exported FROM notes ORDER BY seq",
    "SELECT seq,model,version,dims,status,typeof(embedding),hex(embedding) FROM vectors ORDER BY model,version,seq",
    "SELECT digest FROM imports ORDER BY digest"]) {
    for (const row of db.prepare(query).iterate()) hash.update(JSON.stringify(row) + "\n");
  }
  return hash.digest("hex");
}

// The caller owns the companion lock. VACUUM INTO includes committed WAL frames.
// Install a private, verified, standalone first-use snapshot without replacing it.
export async function ensureBackup(file) {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = path.dirname(file);
  const backup = path.join(dir, "local-memory.before-blood.sqlite");
  // A replacement database must never inherit a different store's backup.
  const source = fs.statSync(file, { bigint: true });
  const receipt = backup + ".source";
  const fingerprint = digest => [source.dev, source.ino, source.birthtimeNs, digest].join(":");
  const inspect = name => {
    const db = new DatabaseSync(name, { readOnly: true });
    try { return verify(db); } finally { db.close(); }
  };
  if (fs.existsSync(backup)) {
    if (!fs.lstatSync(backup).isFile() || !fs.existsSync(file) || fs.statSync(backup).ino === fs.statSync(file).ino) {
      throw Error("Invalid Blood backup or missing original SQLite store. Check the profile before switching.");
    }
    const digest = inspect(backup);
    if (!fs.existsSync(receipt) || fs.readFileSync(receipt, "utf8") !== fingerprint(digest)) {
      throw Error("The retained backup does not match this SQLite store. Fast mode refused.");
    }
    return backup;
  }
  const tmp = tempPath(backup);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const expected = verify(db);
    fs.closeSync(fs.openSync(tmp, "wx", 0o600));
    db.prepare("VACUUM INTO ?").run(tmp);
    if (inspect(tmp) !== expected) throw Error("Backup contents changed. Fast mode refused.");
    const fd = fs.openSync(tmp, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.linkSync(tmp, backup);
    fs.writeFileSync(receipt, fingerprint(expected), { flag: "wx", mode: 0o600, flush: true });
    if (process.platform !== "win32") {
      const folder = fs.openSync(dir, "r");
      try { fs.fsyncSync(folder); } finally { fs.closeSync(folder); }
    }
    return backup;
  } finally {
    db.close();
    fs.rmSync(tmp, { force: true });
  }
}

async function proof(settings) {
  const { pid, token, port } = settings;
  if (!Number.isSafeInteger(pid) || pid <= 1 || !token || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const nonce = randomUUID();
  const res = await fetch("http://127.0.0.1:" + port + "/health?nonce=" + nonce,
    { signal: AbortSignal.timeout(1000), redirect: "error" }).catch(() => null);
  if (!res) return null;
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.proof !== createHmac("sha256", token).update(nonce).digest("hex") ||
      (body.pid != null && body.pid !== pid)) throw Error("Refusing to stop an unverified coordinator.");
  return body;
}

export async function stopCoordinator(settings) {
  if (!settings.pid) return;
  const health = await proof(settings);
  if (!health) {
    try { process.kill(settings.pid, 0); } catch (e) { if (e.code === "ESRCH") return; throw e; }
    throw Error("Coordinator identity could not be verified. Stop it before switching.");
  }
  if (readLocal().pid !== settings.pid || settings.pid === process.pid) throw Error("Coordinator changed. Retry the switch.");
  process.kill(settings.pid, "SIGTERM");
  for (let n = 0; n < 100; n++) {
    await wait(50);
    try { process.kill(settings.pid, 0); } catch (e) { if (e.code === "ESRCH") return; throw e; }
  }
  throw Error("Coordinator is still running. No change made.");
}

// Automatic selection must never download a binary, take over a standalone
// profile, or replace a selected embedding provider with keyword-only search.
export function preferInstalledBlood(settings, warn) {
  if (settings.standalone || savedSearch(memoryFile()).provider !== "keywords") return false;
  if (!fs.existsSync(fastBinary())) return false;
  try {
    requireFast();
  } catch {
    warn("Installed Blood is unavailable or failed verification. Using Node.");
    return false;
  }
  try {
    // The first coordinator-only prerelease uses the same version string as
    // newer builds but lacks context selection. Probe it without user data.
    const output = execFileSync(fastBinary(), ["--context-plan"], {
      input: '{"query":"","project":"","audience":"private","notes":[]}',
      encoding: "utf8", timeout: 3000, env: { SystemRoot: process.env.SystemRoot },
    });
    if (output.trim() !== "[]") throw Error("Unexpected context response");
    return true;
  } catch {
    warn("This Blood build lacks compatible context selection. Using Node.");
    return false;
  }
}

export async function switchEngine({ fast, enabled, automatic = false }) {
  const file = localFile();
  const dir = path.dirname(file);
  const settings = readLocal();
  if (fast) {
    if (!sqliteAvailable()) throw Error("Fast mode requires node:sqlite to verify the backup. Update Node first.");
    if (!automatic) await installBlood(fastBinary());
    requireFast();
    if (!installHookFiles(path.join(dir, "hooks"))) throw Error("Could not refresh the installed coordinator. Check the CLI version and retry.");
  }
  await stopCoordinator(settings);
  const unlock = acquireWriter(dir);
  const next = { ...settings, enabled };
  delete next.pid;
  delete next.engine;
  try {
    if (fast) {
      const database = memoryFile();
      openLightStore(database).close();
      await ensureBackup(database);
      const port = Number(process.env.MEMRO_LOCAL_PORT);
      next.port = port && port !== DEFAULT_PORT ? port : 0;
      next.engine = "blood";
    }
    writeFileSafely(file, JSON.stringify(next));
  } finally { unlock(); }
  if (!fast) return;
  let child;
  try {
    child = startFast(next.port);
    for (let n = 0; n < 200 && child.pid && child.exitCode === null && !child.signalCode; n++) {
      await wait(50);
      const cfg = readLocal();
      if (cfg.pid === child.pid && (await proof(cfg))?.engine === "blood") return true;
    }
    throw Error("Blood could not start. Check the SQLite store and writer lock. Node remains the default.");
  } catch (error) {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      child.ref();
      const closed = once(child, "exit");
      child.kill();
      await closed;
    }
    const release = acquireWriter(dir);
    try {
      delete next.engine;
      writeFileSafely(file, JSON.stringify(next));
    } finally { release(); }
    if (automatic) return false;
    throw error;
  }
}
