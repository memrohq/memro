// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { parentPort } from "node:worker_threads";
import { scanBlock } from "./light-vectors.js";

parentPort.on("message", ({ blocks, query, size }) => {
  const result = scanBlock(blocks, query, size);
  parentPort.postMessage(result, [result.buffer]);
});
