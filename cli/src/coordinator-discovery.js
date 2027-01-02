// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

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
  } catch { return null; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
  if (!health) return null;
  if (verify && health.proof !== createHmac("sha256", token).update(nonce).digest("hex")) {
    throw new CoordinatorError("unverified", "Could not verify the local coordinator. Check the saved port with memro local status.");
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

function unavailable(local) {
  if (validPort(local.port) && running(local.pid)) {
    return new CoordinatorError("unreachable", "Local coordinator is running but unreachable from here. Allow this app to reach 127.0.0.1:" + local.port + " through the sandbox or firewall.");
  }
  return new CoordinatorError("not_running", "Local coordinator is not running. Run `memro local on` in a shell that can start Node, then retry.");
}

export async function discoverCoordinator(script, { verify = true, signal, env } = {}) {
  signal?.throwIfAborted();
  const initial = registration();
  const target = await probeCoordinator(initial, { verify, signal });
  signal?.throwIfAborted();
  if (target) return target;
  if (validPort(initial.port) && running(initial.pid) && writerBusy()) throw unavailable(initial);

  let child, failed = false;
  try {
    const file = script();
    child = spawn(process.execPath, [file], { cwd: path.parse(file).root, detached: true, stdio: "ignore", env });
    child.once("error", () => { failed = true; });
    child.unref();
  } catch { throw unavailable(initial); }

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
    if (local.pid !== initial.pid && validPort(local.port) && running(local.pid)) throw unavailable(local);
    if (!waitingForWinner && (child.exitCode !== null || child.signalCode)) {
      if (!writerBusy()) break;
      waitingForWinner = true;
    }
  }
  throw unavailable(registration());
}
