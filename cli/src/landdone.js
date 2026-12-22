import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const stopped = new Set(["finished", "stopped", "crashed"]);

export function normalizeCheckout(value, platform = process.platform, realpath = fs.realpathSync.native) {
  const pathApi = platform === "win32" ? path.win32 : path;
  let resolved;
  try { resolved = realpath(value); }
  catch { resolved = pathApi.resolve(value); }
  const normalized = pathApi.resolve(resolved).replace(/\\/g, "/");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function sameCheckout(left, right, platform = process.platform, realpath = fs.realpathSync.native) {
  return normalizeCheckout(left, platform, realpath) === normalizeCheckout(right, platform, realpath);
}

function withinCheckout(cwd, top, platform) {
  const current = normalizeCheckout(cwd, platform);
  const root = normalizeCheckout(top, platform).replace(/\/$/, "");
  return current === root || current.startsWith(`${root}/`);
}

function checkoutOf(claim) {
  return claim.status?.checkout || claim.status?.checkout_tag || claim.status?.worktree ||
    claim.intent?.match(/\[([^\]]+)\]/)?.[1]?.split(" [memro-")[0] || "";
}

/** Remove a clean landed worktree after checking the live agent board again. */
export async function landDone({ top, mainDir, branch, session, cwd, gitAt, activeClaims, platform = process.platform }) {
  gitAt ||= (directory, ...args) => execFileSync("git", args, {
    cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (sameCheckout(top, mainDir, platform)) throw new Error("Refusing to remove the main checkout.");
  if (gitAt(top, "status", "--porcelain")) {
    throw new Error("The worktree has uncommitted or untracked files; keeping it.");
  }
  const tip = gitAt(top, "rev-parse", "HEAD");
  try { gitAt(mainDir, "merge-base", "--is-ancestor", tip, "HEAD"); }
  catch { throw new Error(`The landed branch tip ${tip.slice(0, 12)} is not in the main checkout; keeping the worktree.`); }
  const peer = activeClaims.find((claim) => {
    const checkout = checkoutOf(claim).split("@")[0];
    return claim.resource?.startsWith("agents/") && claim.session_id !== session &&
      !stopped.has(claim.status?.state) && checkout && sameCheckout(checkout, top, platform);
  });
  if (peer) throw new Error(`Live agent ${peer.session_id || peer.resource} is using this worktree; keeping it.`);

  if (platform === "win32" && withinCheckout(cwd, top, platform)) {
    console.log(`On Windows, this terminal is inside the worktree. cd ${JSON.stringify(mainDir)}, then run: git worktree remove ${JSON.stringify(top)}`);
    return;
  }
  gitAt(mainDir, "worktree", "remove", top);
  gitAt(mainDir, "branch", "-d", branch);
  console.log(`Removed worktree ${top} and local branch ${branch}.`);
  if (withinCheckout(cwd, top, platform)) console.log(`cd ${JSON.stringify(mainDir)}`);
}
