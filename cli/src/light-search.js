// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { lightCoverage, lightDatabase, sqliteAvailable } from "./light-store.js";
import { installModel, localProfile, modelDir, modelFilesStatus, profileFor } from "./light-model.js";

// The worker already drains its FIFO serially. Admit a burst while bounding
// outstanding messages (including timed-out work until the worker drains it).
const maxPending = 128;
const queryTimeout = 1000;
const settings = root => path.join(root, "light-search.json");
// Read only the saved choice. Setup should never open the notes database,
// probe a provider or print an arbitrary model name from the settings file.
function savedSearch(file) {
  try {
    const config = JSON.parse(fs.readFileSync(settings(path.dirname(file)), "utf8"));
    if (config?.provider === "keywords") return { provider: "keywords" };
    return { provider: config.provider, profile: profileFor(config) };
  } catch (error) {
    return { provider: error.code === "ENOENT" ? "keywords" : "unknown" };
  }
}

export function lightSetupSummary(file) {
  const { provider } = savedSearch(file);
  switch (provider) {
    case "openai":
    case "voyage": {
      const name = provider === "openai" ? "OpenAI" : "Voyage AI";
      return {
        label: "Local memory · " + name + " embeddings",
        disclosure: "Existing notes, new notes and searches may be sent to " + name + ". API charges may apply.",
      };
    }
    case "keywords": return {
      label: "Local memory · keyword search matches words and may miss paraphrases. " +
        (sqliteAvailable() ? "Download the local model for semantic search with " : "Update Node to enable node:sqlite, then run ") +
        `npx memro-cli embeddings use local --model ${localProfile.model} --yes`,
    };
    case "local": return { label: "Local memory · on-device model selected" };
    case "ollama": return { label: "Local memory · local Ollama selected" };
    default: return { invalid: true, label: "Cannot verify search settings. Run npx memro-cli connect." };
  }
}

// Report saved configuration and on-disk coverage, never provider health.
export function lightSearchStatus(file) {
  const { provider, profile } = savedSearch(file);
  if (provider === "keywords") return "Light search is configured for keywords only.";
  if (!profile) return "Cannot read Light search settings. Run memro connect to choose a search option.";
  // A configured Ollama model is external input. Do not print arbitrary
  // settings, provider credentials or note content in terminal diagnostics.
  const label = provider === "ollama" ? "Ollama" : provider + " · " + profile.model;
  const detail = provider === "local" ? (profile.bytes / 1e6).toFixed(1) + " MB download · on device"
    : provider === "ollama" ? "local service" : "sends notes and searches to the provider · API charges may apply";
  let prefix = "Configured Light search · " + label + " · " + detail + "\n";
  if (!sqliteAvailable()) return prefix + "Index unavailable in this Node runtime. Use Node with node:sqlite.";
  if (provider === "local") {
    const status = modelFilesStatus(modelDir(path.dirname(file), profile.model), profile.assets);
    prefix += status === "verified" ? "On-device model files verified.\n"
      : "On-device model files " + status + ". Memro uses keywords if the model cannot load.\n" +
        "Restore with npx memro-cli embeddings use local --model " + profile.model + "\n";
  }
  let counts;
  try { counts = lightCoverage(file, profile); }
  catch { return prefix + "Cannot read the local index. Run memro doctor."; }
  if (!counts) return prefix + "No local index yet.";
  return prefix + counts.ready + " of " + counts.total + " notes indexed" +
    (counts.failed ? " · " + counts.failed + " failed" : "") +
    (counts.total ? " · " + Math.floor(100 * counts.ready / counts.total) + "% coverage" : "") + ".";
}

export async function configureLight(root, config, download = installModel) {
  if (config.provider !== "keywords") profileFor(config);
  if (config.provider === "local") await download(modelDir(root, config.model), fetch, config.model);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = settings(root) + "." + randomUUID();
  const { provider, model, digest } = config;
  fs.writeFileSync(temp, JSON.stringify({ provider, model, digest }), { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, settings(root));
}

export function lightSearch(file, { db, sequences }, idleMs = 60000) {
  const root = path.dirname(file);
  const configFile = settings(root);
  let current, config, closed = false, cached = false;
  const stopping = new Set();
  function retire() {
    if (!current) return;
    const done = current.close();
    stopping.add(done);
    done.finally(() => stopping.delete(done));
    current = undefined;
  }
  function wake() {
    if (!closed && config && sequences.length && !current) {
      current = startWorker(file, root, configFile, sequences, config, cached, idleMs, complete => {
        cached = complete;
        retire();
      });
    }
    return current;
  }
  function refresh() {
    if (closed) return;
    retire();
    config = undefined;
    try {
      const candidate = JSON.parse(fs.readFileSync(configFile, "utf8"));
      if (candidate.provider === "keywords") return;
      const { model, version, dims } = profileFor(candidate);
      // A restart with a complete index should not load the model. Resume
      // interrupted backfills and model changes even without a new save.
      cached = !db.prepare(`SELECT 1 FROM notes n WHERE n.exported=0 AND NOT EXISTS
        (SELECT 1 FROM vectors v WHERE v.seq=n.seq AND v.model=? AND v.version=?
         AND v.status='ready' AND (? IS NULL OR v.dims=?) AND length(v.embedding)=4*v.dims)
        LIMIT 1`).get(model, version, dims ?? null, dims ?? null);
      config = candidate;
      if (!cached) wake();
    } catch { /* Continue using keywords when settings are unavailable. */ }
  }
  refresh();
  fs.watchFile(configFile, { interval: 500, persistent: false }, refresh);
  return {
    // An external removal can move every subsequent vector to another offset.
    reload: refresh,
    get indexed() { return current?.indexed || 0; },
    get enabled() { return !!config; },
    get running() { return !!current || stopping.size > 0; },
    get generation() {
      return current?.indexed === sequences.length ? current?.generation : undefined;
    },
    added(seq) {
      sequences.push(seq);
      cached = false;
      if (current) current.added(seq);
      else wake(); // The initial snapshot already contains this sequence.
    },
    async scores(query) { return wake()?.scores(query) ?? { fallback: "unavailable" }; },
    close() {
      closed = true;
      fs.unwatchFile(configFile, refresh);
      retire();
      return Promise.all(stopping);
    },
  };
}

function startWorker(file, root, configFile, sequences, config, cached, idleMs, sleep) {
  let worker, timer;
  try {
    worker = new Worker(new URL("./light-worker.js", import.meta.url), {
      workerData: { database: lightDatabase(file), dir: modelDir(root, config.provider === "local" ? config.model : undefined), config, configFile, sequences, cached },
      execArgv: [],
    });
  } catch { return null; }
  const generation = config.provider === "local" ? Symbol("local model") : undefined;
  const pending = new Map();
  let next = 0, stopped = false, indexed = 0;
  function stop() {
    clearTimeout(timer);
    stopped = true;
    for (const done of pending.values()) done({ fallback: "unavailable" });
    pending.clear();
  }
  worker.on("error", () => { if (!stopped) sleep(false); });
  worker.on("exit", () => { if (!stopped) sleep(false); });
  worker.on("message", ({ id, scores, fallback, ready, count, length }) => {
    if (stopped) return;
    if (ready) {
      indexed = count;
      if (!pending.size && length === sequences.length) {
        clearTimeout(timer);
        timer = setTimeout(() => sleep(indexed === sequences.length), idleMs);
        timer.unref();
      }
    }
    else {
      pending.get(id)?.(scores ? { scores } : { fallback: fallback || "unavailable" });
      pending.delete(id);
    }
  });
  worker.unref();
  return {
    get generation() { return stopped ? undefined : generation; },
    get indexed() { return indexed; },
    added(seq) { clearTimeout(timer); if (!stopped) worker.postMessage({ seq }); },
    async scores(query) {
      if (stopped) return { fallback: "unavailable" };
      if (pending.size >= maxPending) return { fallback: "overload" };
      // Allow queued on-device inference some headroom. Keep the original
      // deadline for external providers so stale queries never leave the machine.
      const timeout = queryTimeout + (generation ? Math.min(3000, pending.size * 25) : 0);
      clearTimeout(timer);
      const id = ++next;
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve({ fallback: "timeout" }), timeout);
        pending.set(id, result => { clearTimeout(timer); resolve(result); });
        worker.postMessage({ id, query, deadline: Date.now() + timeout });
      });
    },
    close() { stop(); return worker.terminate(); },
  };
}
