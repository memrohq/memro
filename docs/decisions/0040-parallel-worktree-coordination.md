# 0040. Coordination for parallel worktrees
Date: 2026-12-07 · Status: Proposed

## Context

Memro already serialized edits inside one checkout and had file-level warnings
when separate checkouts claimed the same path. Those warnings could not tell
whether branches would actually conflict. Two agents changed the same four
files in separate worktrees this week; both continued after a warning and the
merge produced 13 conflicts. Another session also committed files from a live
agent's worktree.

## Decision

- Keep same-checkout edits waiting for the holder. Cross-worktree edits stay
  available when branches merge cleanly. The detector is the only source of
  cross-worktree conflict notices; a clean `git merge-tree --write-tree`
  result is silent. If git is unavailable or times out, log a local diagnostic
  and stay silent.
- On the local machine, periodically and after debounced PostToolUse edits,
  snapshot each live worktree's committed and uncommitted changes and run
  `git merge-tree --write-tree` between agent branches and against the target
  branch. Use conflict hunks and local diff context to report repo-relative
  paths, line ranges and a nearby function name where available. Across
  machines, compare only `changed_files` path/range summaries; never send file
  contents or function source.
- On a conflict, give the editing agent a direction to switch tasks or
  coordinate, then rebase onto the landed branch and rerun tests. Send the
  other agent one inbox notice per unordered pair per hour. The board records
  v1 `waiting_reason: conflict` and the `conflicts` pair on both agent cards.
  The inbox remains usable in plain terminals, Orca, T3 Code and herdr; waking
  a session is optional and belongs to the board's workspace adapter.
- At the first task prompt, ask the agent to declare expected directories or
  modules with `memro plan <paths...>` (connected sessions only: a plan needs an account). Compare plans and current edits in the
  same repository. A plan stores paths, branch and checkout identity only.
- Make `memro land` the one-at-a-time merge queue. It rebases the selected
  branch on the target checkout, refuses a stacked branch until its configured
  base is already part of that target, fast-forwards one branch, and messages
  live agents whose changed ranges overlap so they rebase and rerun tests.
- A live agent owns its worktree. Deny another session's git write commands
  (`add`, `commit`, `reset`, `stash`, `checkout`, `restore`, `rebase`, `merge`,
  `push`) there. A user-approved retry may set
  `MEMRO_ALLOW_OWNED_WORKTREE_GIT_WRITE=1`. Keep the shared-checkout add/commit
  guard and same-checkout wait behavior unchanged.
- A session can visit another checkout for a review. Only a live lease or
  its latest checkout report can establish ownership (#874). To clear a
  stale visit, have that session run a read-only command such as `git status`
  through its hook in the checkout it returned to. Its fresh status retires
  the old synced presence without releasing any files or another session's
  lease. A later sync of the old report does not count as a new visit.
  For worktree ownership, a newer direct report from the same session
  supersedes a synced copy of a cloud grant, but Memro still checks
  per-file claims.
- Changed file names and line ranges travel only when `share_intents` is on;
  cap them at 100 files and 20 ranges per file. Status is v1 and carries no
  source content. Hook integrations use git, the local coordinator and server,
  never a terminal application's API.

## Consequences

- Both sides receive actionable conflict guidance before the second branch
  commits when the detector runs successfully. If it cannot run, the hook stays
  available and records a local diagnostic.
- Same-checkout edits continue to wait and same-checkout git writes continue
  to be guarded; worktree ownership prevents a different session mutating a
  live agent's branch.
- Plans and status expose paths and line ranges only. They never include file
  contents. The benchmark plan is preregistered in
  `docs/benchmarks/coordination-v3-plan.md`; its result must include ties and
  losses.
- `memro land` performs the queue action. It does not resolve conflict hunks
  automatically; agents still resolve and test their own rebases.
