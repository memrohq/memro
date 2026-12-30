// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The Memro state root. Tests and benchmark runs can isolate all local state. */
export const memroHome = (env = process.env) => path.resolve(env.MEMRO_HOME || os.homedir());

const LOG_MAX_BYTES = 10 * 1024 * 1024;

/** Append one line to a hook log, moving a full log to `<file>.1` first so it never grows past ~2x the cap. */
export function appendLog(file, line, maxBytes = LOG_MAX_BYTES) {
  try { if (fs.statSync(file).size >= maxBytes) fs.renameSync(file, `${file}.1`); } catch { /* no log yet */ }
  fs.appendFileSync(file, line, { mode: 0o600 });
}
