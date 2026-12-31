// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Query-only worker for an opted-in, persistent local MCP session. No
// provider selection, download path, SQLite handle or inherited credentials.
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { loadLocalModel, localProfile, modelDir } from "./light-model.js";

if (!isMainThread && workerData?.kind === "blood-query") {
  const embed = await loadLocalModel(workerData.dir, localProfile.model);
  parentPort.on("message", async ({ id, text }) => {
    try {
      const vector = await embed(text, true);
      parentPort.postMessage({ id, vector }, [vector.buffer]);
    } catch { parentPort.postMessage({ id }); }
  });
}

export function queryHelper(root, { timeout = 5000, create = dir => new Worker(new URL(import.meta.url), {
  workerData: { kind:"blood-query", dir }, env:{}, execArgv:[],
}) } = {}) {
  let worker, serial = 0;
  const pending = new Map();
  function close() {
    const old = worker;
    worker = null;
    for (const cb of [...pending.values()]) cb(null);
    old?.terminate();
  }
  function start() {
    const child = create(modelDir(root,localProfile.model));
    child.on("message", ({id,vector}) => {
      if (worker === child) pending.get(id)?.(vector);
    });
    const stopped = () => { if (worker === child) close(); };
    child.on("error", stopped);
    child.on("exit", stopped);
    child.unref();
    return child;
  }
  return {
    close,
    async embed(text) {
      if (!text || pending.size >= 8) return null;
      try { worker ??= start(); } catch { return null; }
      const id = ++serial;
      return new Promise(resolve => {
        const timer = setTimeout(close, timeout);
        pending.set(id, vector => {
          clearTimeout(timer);
          pending.delete(id);
          if (!(vector instanceof Float32Array) || vector.length !== localProfile.dims || !vector.every(Number.isFinite)) return resolve(null);
          resolve({ ...localProfile, vector: Array.from(vector) });
        });
        try { worker.postMessage({id,text}); } catch { close(); }
      });
    },
  };
}
