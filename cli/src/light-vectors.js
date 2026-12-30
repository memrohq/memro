// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import os from "node:os";
import { Worker } from "node:worker_threads";


const rows = 512;

export function scanBlock(blocks, query, size) {
  const result = new Float32Array(size);
  const dims = query.length;
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b];
    if (!block) continue;
    const end = Math.min(rows, size - rows * b);
    for (let i = 0, offset = 0; i < end; i++, offset += dims) {
      let sum = 0;
      let j = 0;
      // Independent products hide latency in the hot loop. Keep the same
      // accumulation order and a scalar tail for arbitrary provider widths.
      for (; j + 3 < dims; j += 4) {
        sum += block[offset + j] * query[j];
        sum += block[offset + j + 1] * query[j + 1];
        sum += block[offset + j + 2] * query[j + 2];
        sum += block[offset + j + 3] * query[j + 3];
      }
      for (; j < dims; j++) sum += block[offset + j] * query[j];
      result[rows * b + i] = sum;
    }
  }
  return result;
}

// Unit vectors in contiguous blocks. A coordinator serializes searches.
// Large histories share the matrix with at most three additional workers.
export function vectorIndex(dims, concurrency = Math.min(4, Math.max(1, (os.availableParallelism?.() || 2) - 1))) {
  const blocks = [], workers = [];
  let size = 0;
  return {
    put(index, vector) {
      if (vector.length !== dims) throw Error("Vector dimensions changed.");
      const block = blocks[Math.floor(index / rows)] ??= new Float32Array(new SharedArrayBuffer(4 * dims * rows));
      block.set(vector, (index % rows) * dims);
      size = Math.max(size, index + 1);
    },
    async scores(query) {
      if (query.length !== dims) throw Error("Query dimensions changed.");
      const count = Math.min(concurrency, Math.ceil(size / 25000));
      if (count <= 1) return scanBlock(blocks, query, size);
      const stride = Math.ceil(blocks.length / count);
      const parts = [];
      for (let n = 1; n < count; n++) {
        const start = stride * n;
        const worker = workers[n] ??= new Worker(new URL("./light-scan.js", import.meta.url), { execArgv: [] });
        parts.push(new Promise((resolve, reject) => {
          function clear() {
            worker.off("message", done);
            worker.off("exit", failed);
            worker.off("error", failed);
          }
          function done(slice) { clear(); resolve(slice); }
          function failed() {
            clear();
            workers[n] = undefined;
            reject(Error("Vector scan interrupted."));
          }
          worker.once("message", done);
          worker.once("exit", failed);
          worker.once("error", failed);
        }));
        worker.postMessage({ blocks: blocks.slice(start, start + stride), query,
          size: Math.min(rows * stride, size - rows * start) });
      }
      const result = new Float32Array(size);
      result.set(scanBlock(blocks.slice(0, stride), query, rows * stride));
      const slices = await Promise.all(parts);
      slices.forEach((slice, i) => result.set(slice, (i + 1) * rows * stride));
      return result;
    },
    close() { return Promise.all(workers.map(w => w?.terminate())); },
  };
}
