# 0040. Coordination for parallel worktrees
Date: 2026-12-07 · Status: Proposed

## Context

Memro already serialized edits inside one checkout and warned when separate
checkouts claimed the same path. The cross-worktree warning was one-sided and
advisory: the editor saw it, the holder might only hear on a later edit, and a
commit or push gave no actionable overlap check. Status task labels could also
remain stale while an agent changed direction.

## Decision

- Keep same-checkout edits waiting for the holder. Keep cross-worktree edits
  non-blocking because their files are separate until branches meet.
- When a cross-worktree edit overlaps a live hold or intent, notify the other
  session in `inbox/<session>` and show a pair event on the board. A Postgres
  key over the unordered sessions and normalized resource limits the notice to
  once per hour across machines and server instances. The inbox write and
  `conflict-pair-notified` event are one transaction.
- Before `git add` or `git commit`, refuse only when the selected files are
  held by another live session in the same checkout. A user-approved retry may
  set `MEMRO_ALLOW_WIP_COMMIT=1`. Before commit or push, warn on matching files
  held in other checkouts or listed as changed on another live agent's branch.
  The warning names the session, branch and paths, and recommends rebasing
  before pushing. It never blocks cross-worktree work.
- Put a capped branch and changed-path summary in the existing agent status
  intent so hooks can compare branches without sending file contents. Refresh
  it at prompts and before commit or push. The `memrod` runtime includes the
  same tags on its status renewals for agents it launches. The task remains the
  latest user prompt's shortened, redacted first line; tool-provided plan/step
  fields fill an empty task when available.
- Reuse coordination event storage and the weekly digest's event pipeline.
  Emit `conflict-pair-notified`, `push-overlap-warned`, and
  `wip-commit-refused`. After a recorded overlap, a CLI post-tool hook emits
  `overlap-resolved` when a merge or rebase changes HEAD and leaves no conflict
  or in-progress operation markers. It records only paths and session IDs, not
  command output or file contents.

## Consequences

- Both sides learn about likely conflicts while edits are still in progress.
- A user can distinguish a same-checkout work-in-progress refusal from an
  advisory cross-worktree warning.
- Branch paths and task labels remain small; prompts, unredacted secrets, and
  file contents are not added to event telemetry.
- Merge conflict resolution remains a Git operation. Memro warns and
  recommends order; it does not automatically rebase or merge agent branches.
