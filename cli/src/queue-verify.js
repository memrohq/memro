// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "./child.js";

export const pinnedImage = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

// The trusted image owns the test entrypoint. Only the candidate's checkout
// is mounted, never its Git directory, the source repo, or a Docker socket.
export function verifyCandidate({ image, tree, scratch, run, system, spawn = spawnSync }) {
  if (!pinnedImage(image)) throw new Error("Verification requires a local Docker image ID.");
  const work = fs.mkdtempSync(path.join(scratch, "verify-"));
  const src = path.join(work, "src");
  const env = { ...system, HOME: work, USERPROFILE: work, DOCKER_CONFIG: work, TMP: work, TEMP: work };
  const docker = (args, timeout = 30000) => spawn("docker", args,
    { cwd: work, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 65536 });
  let id;
  try {
    if (/[,\r\n"]/.test(src)) throw new Error("Unsupported temporary path for Docker verification.");
    // Give each tree a new index. Do not use git archive, which can silently
    // drop tests marked export-ignore. Never fetch submodules or LFS objects.
    const index = { GIT_INDEX_FILE: path.join(work, "index") };
    fs.mkdirSync(src, { mode: 0o755 });
    run(["read-tree", tree], undefined, index);
    const files = run(["ls-files", "--stage", "-z"], undefined, index);
    if (files.split("\0").some(f => f.startsWith("160000 "))) return { status: "unsupported submodule" };
    run(["--work-tree=" + src, "checkout-index", "--all"], undefined, index);
    const create = docker(["create", "--pull=never", "--network=none", "--read-only",
      "--user=65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--pids-limit=256", "--cpus=2", "--memory=2g", "--log-driver=none",
      "--tmpfs=/tmp:rw,nosuid,nodev,size=512m,mode=1777", "--env=HOME=/tmp",
      "--mount", "type=bind,source=" + src + ",target=/src,readonly", "--workdir=/src", image]);
    if (create.status !== 0 || !/^[a-f0-9]{64}$/.test(create.stdout.trim())) {
      throw new Error("Cannot create the verification container. Check local Docker access and the pinned image ID.");
    }
    id = create.stdout.trim();
    // Avoid forwarding untrusted test output to the terminal, board or logs.
    const start = spawn("docker", ["start", "--attach", id], {
      cwd: work, env, stdio: "ignore", timeout: 600000, killSignal: "SIGKILL",
    });
    if (start.error?.code === "ETIMEDOUT") return { status: "timeout" };
    const inspect = docker(["inspect", "--format", "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}", id]);
    const state = inspect.status === 0 && /^exited (\d+) (true|false)$/.exec(inspect.stdout.trim());
    if (start.error || start.signal || !state) throw new Error("Could not confirm the verification container's exit status.");
    const exitCode = Number(state[1]);
    const passed = start.status === 0 && exitCode === 0 && state[2] === "false";
    return { status: passed ? "passed" : "failed", exitCode, oom: state[2] === "true" };
  } finally {
    const cleanup = id && docker(["rm", "--force", "--volumes", id]);
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    if (cleanup && cleanup.status !== 0) throw new Error("Could not remove verification container " + id);
  }
}
