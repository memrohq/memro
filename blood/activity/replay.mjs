// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Same observed-grant laws as model/activity.blood. No compiler or subprocess.
export function inspect(raw) {
  const seen = new Map();
  let frame = 0;
  for (const line of raw.trim().split("\n")) {
    frame++;
    const invalid = "invalid frame " + frame;
    let rows;
    try { rows = JSON.parse(line); } catch { return invalid; }
    if (!Array.isArray(rows)) return invalid;
    const paths = new Map();
    for (const row of rows) {
      if (![row?.path,row?.owner,row?.grant].every(n=>Number.isSafeInteger(n) && n>0)) return invalid;
      const {path,owner,grant} = row;
      if (paths.has(path)) return paths.get(path)===owner ? "duplicate grant frame "+frame : "exclusive frame "+frame+" path "+path;
      paths.set(path,owner);
      const old = seen.get(grant);
      if (old && (old.path!==path || old.owner!==owner)) return "changed identity frame "+frame;
      if (old && old.frame+1!==frame) return "revived frame "+frame+" grant "+grant;
      seen.set(grant,{path,owner,frame});
    }
  }
  return seen.size ? "" : "no grants observed";
}

if (path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const file=process.argv[2];
  if (process.argv.length!==3 || !fs.lstatSync(file).isFile() || fs.statSync(file).size>8388608)
    throw Error("Supply one regular trace file up to 8 MiB");
  const failure = inspect(fs.readFileSync(file,"utf8"));
  console.log(failure || "Observed lease checks passed");
  process.exitCode = failure ? 1 : 0;
}
