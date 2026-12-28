// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { lightDatabase } from "./light-store.js";
import { installModel, modelDir, profileFor } from "./light-model.js";

const queryTimeout = 1000;
const settings = root => path.join(root, "light-search.json");
export async function configureLight(root, config, download = installModel) {
  if (config.provider !== "keywords") profileFor(config);
  if (config.provider === "local") await download(modelDir(root, config.model), fetch, config.model);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = settings(root) + "." + randomUUID();
  const { provider, model, digest } = config;
  fs.writeFileSync(temp, JSON.stringify({ provider, model, digest }), { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, settings(root));
}

export function lightSearch(file, sequences) {
  const root = path.dirname(file);
  const configFile = settings(root);
  let current;
  function refresh() {
    current?.close();
    current = startWorker(file, root, configFile, sequences);
  }
  refresh();
  // Atomic settings replacement also covers a coordinator that was started
  // before the first model was installed. A stopped worker resolves pending
  // searches with keyword fallback.
  fs.watchFile(configFile, { interval: 500, persistent: false }, refresh);
  return {
    get indexed() { return current?.indexed || 0; },
    get enabled() { return !!current; },
    get generation() {
      return current?.indexed === sequences.length ? current?.generation : undefined;
    },
    added(seq) { sequences.push(seq); current?.added(seq); },
    scores(query) { return current.scores(query); },
    close() {
      fs.unwatchFile(configFile, refresh);
      return current?.close();
    },
  };
}

function startWorker(file, root, configFile, sequences) {
  let config, worker;
  try {
    config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (config.provider === "keywords") return null;
    profileFor(config);
    worker = new Worker(new URL("./light-worker.js", import.meta.url), {
      workerData: { database: lightDatabase(file), dir: modelDir(root, config.provider === "local" ? config.model : undefined), config, configFile, sequences },
      execArgv: [],
    });
  } catch { return null; }
  const generation = config.provider === "local" ? Symbol("local model") : undefined;
  const pending = new Map();
  let next = 0, stopped = false, indexed = 0;
  function stop() {
    stopped = true;
    for (const done of pending.values()) done(null);
    pending.clear();
  }
  worker.on("error", stop);
  worker.on("exit", stop);
  worker.on("message", ({ id, scores, ready, count }) => {
    if (ready) indexed = count;
    else {
      pending.get(id)?.(scores);
      pending.delete(id);
    }
  });
  worker.unref();
  return {
    get generation() { return stopped ? undefined : generation; },
    get indexed() { return indexed; },
    added(seq) { if (!stopped) worker.postMessage({ seq }); },
    async scores(query) {
      if (stopped || pending.size >= 4) return null;
      const id = ++next;
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), queryTimeout);
        pending.set(id, scores => { clearTimeout(timer); resolve(scores); });
        worker.postMessage({ id, query, deadline: Date.now() + queryTimeout });
      });
    },
    close() { stop(); return worker.terminate(); },
  };
}
