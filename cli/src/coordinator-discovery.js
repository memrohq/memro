// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "./child.js";
import { CoordinatorError } from "./coordinator-response.js";
import { acquireWriter } from "./light-store.js";
import { memroHome } from "./home.js";

function registration() {
  try { return JSON.parse(fs.readFileSync(path.join(memroHome(), ".memro", "local.json"), "utf8")) || {}; }
  catch { return {}; }
}

const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;

function running(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === "EPERM" || err.code === "EACCES"; }
}

// A PID is a diagnostic hint only. MCP and installed observers must still
// verify the listener before sending it credentials or private data.
export async function probeCoordinator({ port, token }, { verify = true, signal, timeout = 750 } = {}) {
  if (!validPort(port) || !token) return null;
  const url = "http://127.0.0.1:" + port;
  const nonce = verify ? randomUUID() : "";
  const probe = new AbortController();
  const cancel = () => probe.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, timeout);
  let health;
  try {
    const res = await fetch(url + "/health" + (nonce ? "?nonce=" + nonce : ""), {
      redirect: "error", signal: probe.signal,
    });
    health = res.ok && await res.json();
  } catch {
    // A synchronous Git scan can briefly delay a healthy listener. Allow
    // one longer probe on timeout only. Never retry an actual tool call.
    if (probe.signal.aborted && !signal?.aborted && timeout === 750) {
      return probeCoordinator({ port, token }, { verify, signal, timeout: 1700 });
    }
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
  if (!health) return null;
  if (verify && health.proof !== createHmac("sha256", token).update(nonce).digest("hex")) {
    // The old port can now belong to another app. Never give it the
    // token, but allow a replacement to register on an explicit new port.
    const override = process.env.MEMRO_LOCAL_PORT;
    if (override === "0" || (validPort(Number(override)) && Number(override) !== port)) return null;
    throw new CoordinatorError("unverified", `Could not verify the local coordinator. Check the saved port with ${cliCommand()} local status.`);
  }
  return { url, port, token, memoryMaxChars: health.memory_max_chars, localEmbeddings: health.local_embeddings,
    saveIds: health.save_ids === true, distinct: health.distinct_search, blood: health.engine === "blood", vectors: health.query_vectors === true };
}

// A crashed daemon can leave a PID that now belongs to another program.
// Both offline engines hold this companion lock for their entire lifetime.
// Never open the notes database or keep the lock across a launch.
function writerBusy() {
  const dir = path.join(memroHome(), ".memro");
  if (!fs.existsSync(path.join(dir, "local-writer.sqlite"))) return false;
  try {
    const release = acquireWriter(dir);
    release();
    return false;
  } catch (err) {
    return err.cause?.errcode === 5; // SQLITE_BUSY
  }
}

// A signed-in daemon has no SQLite writer lock. Only a failed bind, not
// a live (possibly reused) PID, establishes that its port is occupied.
export const portOccupiedExit = 4;

function unavailable(local, localOnly, portOccupied = false) {
  if (validPort(local.port) && (localOnly ? running(local.pid) && writerBusy() : portOccupied)) {
    return new CoordinatorError("unreachable", "Local coordinator is running but unreachable from here. Check that the sandbox or firewall allows 127.0.0.1:" + local.port + ".");
  }
  return new CoordinatorError("not_running", `Local coordinator is not running. Run \`${cliCommand()} doctor\` in a shell that can start Node, then launch your agents from that shell.`);
}

export async function discoverCoordinator(script, { verify = true, localOnly = true, signal, env } = {}) {
  signal?.throwIfAborted();
  const initial = registration();
  const target = await probeCoordinator(initial, { verify, signal });
  signal?.throwIfAborted();
  if (target) return target;
  const failure = unavailable(initial, localOnly);
  if (failure.code === "unreachable") throw failure;

  let child, failed = false;
  try {
    const file = script();
    child = spawn(process.execPath, [file], { cwd: path.parse(file).root, detached: true, stdio: "ignore", env });
    child.once("error", () => { failed = true; });
    child.unref();
  } catch { throw failure; }

  // A competing launcher can lose the writer lock before the winner
  // registers. Give both launchers the same Windows cold-start window.
  const deadline = performance.now() + 10_000;
  let waitingForWinner = false;
  while (!failed && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    signal?.throwIfAborted();
    const local = registration();
    const next = await probeCoordinator(local, { verify, signal });
    signal?.throwIfAborted();
    if (next) return next;
    if (local.pid !== initial.pid) {
      const error = unavailable(local, localOnly);
      if (error.code === "unreachable") throw error;
    }
    if (!waitingForWinner && (child.exitCode !== null || child.signalCode)) {
      // An installed observer may launch a local writer even without
      // offline credentials. Its sibling can still be preparing SQLite.
      if (localOnly ? !writerBusy() : child.exitCode === portOccupiedExit) break;
      waitingForWinner = true;
    }
  }
  throw unavailable(registration(), localOnly, child.exitCode === portOccupiedExit);
}
