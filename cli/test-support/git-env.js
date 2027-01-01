// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "../src/child.js";

/** Keep temporary Git repos independent of the host's autocrlf/hooks/settings. */
export function isolateGit(root) {
  const config = path.join(root, "memro-test.gitconfig");
  // An identity too: rebases and commits made by the code under test need one, and only a
  // host with a guessable hostname (a Mac) would supply it otherwise.
  fs.writeFileSync(config, "[core]\n\tautocrlf = false\n\tfscache = true\n[user]\n\tname = memro-test\n\temail = test@example.test\n");
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_OPTIONAL_LOCKS = "0";
  process.env.GIT_TERMINAL_PROMPT = "0";
}

// Windows CI can spend over five seconds on a single fixture commit.
// Building the Git history is separate from the symbol scan's deadline.
export function fixtureGit(cwd) {
  // The suites replace process.env. Pass a copy so Git gets their isolated
  // identity even when Node would otherwise inherit the OS environment.
  return (...args) => execFileSync("git", args, {
    cwd, env: { ...process.env }, encoding: "utf8", timeout: 20_000,
  }).trim();
}
