import path from "node:path";

const stopped = new Set(["finished", "stopped", "crashed"]);

function checkoutOf(claim) {
  return claim.status?.checkout || claim.status?.checkout_tag || claim.status?.worktree ||
    claim.intent?.match(/\[([^\]]+)\]/)?.[1]?.split(" [memro-")[0] || "";
}

/** Remove a clean landed worktree after checking the live agent board again. */
export async function landDone({ top, mainDir, branch, session, cwd, git, activeClaims }) {
  top = path.resolve(top);
  mainDir = path.resolve(mainDir);
  if (top === mainDir) throw new Error("Refusing to remove the main checkout.");
  if (git("-C", top, "status", "--porcelain")) {
    throw new Error("The worktree has uncommitted or untracked files; keeping it.");
  }
  const tip = git("-C", top, "rev-parse", "HEAD");
  try { git("-C", mainDir, "merge-base", "--is-ancestor", tip, "HEAD"); }
  catch { throw new Error(`The landed branch tip ${tip.slice(0, 12)} is not in the main checkout; keeping the worktree.`); }
  const peer = activeClaims.find((claim) => {
    const checkout = checkoutOf(claim).split("@")[0];
    return claim.resource?.startsWith("agents/") && claim.session_id !== session &&
      !stopped.has(claim.status?.state) && checkout && path.resolve(checkout) === top;
  });
  if (peer) throw new Error(`Live agent ${peer.session_id || peer.resource} is using this worktree; keeping it.`);

  git("-C", mainDir, "worktree", "remove", top);
  git("-C", mainDir, "branch", "-d", branch);
  console.log(`Removed worktree ${top} and local branch ${branch}.`);
  if (path.resolve(cwd) === top || path.resolve(cwd).startsWith(top + path.sep)) {
    console.log(`cd ${JSON.stringify(mainDir)}`);
  }
}
