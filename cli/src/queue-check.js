// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "./child.js";
import { verifyCandidate } from "./queue-verify.js";
import { replayQueue } from "./queue-replay.js";

const oid = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

// Rehearse the cumulative tree without touching the source index, refs, Git
// config or object store. Do not load project merge drivers or fetch missing
// objects. Synthetic commits retain ancestry for stacked branches.
export function rehearse(cwd, queue, replayDir, { image, spawn } = {}) {
  if (image) {
    queue.verifyImage = image;
    queue.verification = "incomplete";
  }
  const roots = queue.order.filter(row => row.base === queue.target);
  if (!roots.length) return;
  let tip = queue.targetTip || roots[0].baseTip;
  if (!oid(tip) || (!queue.targetTip && roots.some(row => row.baseTip !== tip))) {
    throw new Error("Target tip changed or is missing. Refresh the queue before checking it.");
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memro-queue-check-"));
  try {
    // Git for Windows may reject the Win32 null device as a config file.
    // Give Git a real, empty config and only the OS paths it needs.
    const emptyConfig = path.join(scratch, "empty.gitconfig");
    fs.writeFileSync(emptyConfig, "", { flag: "wx" });
    const system = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(path|systemroot|windir|comspec|pathext)$/i.test(name)));
    const env = { ...system, HOME: scratch, USERPROFILE: scratch, TMP: scratch, TEMP: scratch,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig, GIT_ATTR_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };
    const git = (dir, ...args) => spawnSync("git", args, { cwd: dir, env, encoding: "utf8", timeout: 20000 });
    const source = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "objects");
    if (source.status !== 0) {
      const reason = source.error?.code || source.stderr?.split(/\r?\n/)[0]?.slice(0, 240) || source.status;
      throw new Error("Cannot locate the local Git object store. " + reason);
    }
    const objects = source.stdout.replace(/\r?\n$/, "");
    if (!path.isAbsolute(objects) || /[\r\n]/.test(objects)) throw new Error("Invalid Git object directory.");
    const init = git(scratch, "init", "--bare", "--template=", "--object-format=" + (tip.length === 40 ? "sha1" : "sha256"));
    if (init.status !== 0) throw new Error("Could not initialize the temporary Git repository.");
    fs.writeFileSync(path.join(scratch, "objects", "info", "alternates"), objects + "\n");

    if (git(scratch, "cat-file", "-e", tip + "^{commit}").status !== 0) {
      throw new Error("Missing current target commit. Refresh your local clone.");
    }
    if (replayDir) {
      return replayQueue(queue, path.resolve(cwd, replayDir), tip, (args, input, extra) =>
        spawnSync("git", args, { cwd: scratch, env: { ...env, ...extra }, encoding: "utf8",
          input, timeout: 60000, maxBuffer: 8 * 1024 * 1024 }),
        image && ((tree, run) => verifyCandidate({ image, tree, run, scratch, system, spawn })));
    }
    const applied = new Set();
    for (const row of queue.order) {
      if (row.after.some(parent => !applied.has(parent))) {
        row.check = "waiting for predecessor";
        continue;
      }
      if (!oid(row.head) || !oid(row.baseTip) || git(scratch, "cat-file", "-e", row.head + "^{commit}").status !== 0 ||
          git(scratch, "cat-file", "-e", row.baseTip + "^{commit}").status !== 0) {
        row.check = "missing local commit";
        continue;
      }
      const result = git(scratch, "merge-tree", "--write-tree", "--name-only", "-z", tip, row.head);
      const [tree, ...fields] = (result.stdout || "").split("\0");
      if (result.status === 1 && oid(tree)) {
        row.check = "conflict";
        row.conflicts = fields.slice(0, fields.indexOf(""));
        continue;
      }
      if (result.status !== 0 || !oid(tree)) {
        row.check = "unknown";
        continue;
      }
      const next = git(scratch, "-c", "user.name=Memro", "-c", "user.email=queue@example.invalid",
        "commit-tree", tree, "-p", tip, "-p", row.head, "-m", "Local queue rehearsal");
      if (next.status !== 0 || !oid(next.stdout.trim())) {
        row.check = "unknown";
        continue;
      }
      row.check = "clean";
      row.tree = tree;
      applied.add(row.number);
      tip = next.stdout.trim();
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}
