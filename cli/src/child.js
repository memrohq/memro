// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// The CLI, installed hooks and tests all run in hosts that can lack a console.
// Set the option last so a caller's options cannot turn a console back on.
import child from "node:child_process";

const hidden = (options) => ({ ...options, windowsHide: true });

export function execFile(file, args, options, callback) {
  if (typeof args === "function") return child.execFile(file, [], hidden(), args);
  if (!Array.isArray(args)) return child.execFile(file, [], hidden(args), options);
  if (typeof options === "function") return child.execFile(file, args, hidden(), options);
  return child.execFile(file, args, hidden(options), callback);
}

function withOptions(run) {
  return (file, args, options) => Array.isArray(args)
    ? run(file, args, hidden(options))
    : run(file, [], hidden(args));
}

export const execFileSync = withOptions(child.execFileSync);
export const spawn = withOptions(child.spawn);
export const spawnSync = withOptions(child.spawnSync);
