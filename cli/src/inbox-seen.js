// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { memroHome } from "./home.js";

export const seenFile = (session, home = memroHome()) =>
  path.join(home, ".memro", "hooks", `seen-${String(session).replace(/[^\w-]/g, "_")}.json`);

export const readSeen = (session, home = memroHome()) => {
  try {
    const value = JSON.parse(fs.readFileSync(seenFile(session, home), "utf8"));
    return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
  } catch { return []; }
};
