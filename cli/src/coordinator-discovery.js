// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "./child.js";
import { CoordinatorError } from "./coordinator-response.js";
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

export async function discoverCoordinator(script, { verify = true, signal, env } = {}) {
  const deadline = performance.now() + 4500;
  let child, failed = false;
  do {
    signal?.throwIfAborted();
    const local = registration();
    const target = await probeCoordinator(local, { verify, signal, timeout: Math.min(750, deadline - performance.now()) });
    signal?.throwIfAborted();
    if (target) return target;
    if (validPort(local.port) && running(local.pid)) {
      throw new CoordinatorError("unreachable", "Local coordinator is running but unreachable from here. Allow this app to reach 127.0.0.1:" + local.port + " through the sandbox or firewall.");
    }
    if (!child) {
      try {
        const file = script();
        child = spawn(process.execPath, [file], { cwd: path.parse(file).root, detached: true, stdio: "ignore", env });
        child.once("error", () => { failed = true; });
        child.unref();
      } catch { break; }
    }
    // A competing launcher can lose the writer lock before the winner
    // publishes local.json. A child exit alone isn't a startup failure.
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (!failed && performance.now() < deadline);
  throw new CoordinatorError("not_running", "Local coordinator is not running. Run `memro local on` in a shell that can start Node, then retry.");
}
