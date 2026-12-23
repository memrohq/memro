# Coordination guarantees

What a team can rely on when its agents coordinate through Memro, and how
each is checked. A guarantee is "met" only with a test that would fail
without it.

| Guarantee | What you can trust | Status | Checked by |
|---|---|---|---|
| Claim safety | Two machines can't both acquire the same exclusive resource; an offline machine never grants one (ADR 0047) | Met for cloud claims; one-transaction check pending (marked shortcut) | `TestClaimModes`, server lease tests |
| Integration safety | `main` is never moved to an untested candidate, or to one tested on a different base (ADR 0047 §6) | Met when a test command is configured | `land.test.js` (combined result, gate from main checkout, main moved, retry) |
| Coordination visibility | Agents hear about relevant changes from other machines and teammates: overlapping changes, plans, and a stale base | Met for line-level overlap; function-level pending | `conflicts.test.js`, `plan.test.js`, `TestTenMembersShareOneProject` |
| Team isolation | A teammate's memory is shared only as the owner's policy says; profile memories and memories saved before joining never are; removal stops access | Met | `team_spaces_integration_test.go` |
| Resource safety | Agent output and logs stay bounded, starts wait for capacity and resources, and stopping an agent cleans up its process group (ADR 0046 Phase 1) | Implemented for memrod launches | `home.test.js`, `TestPhase1SharedCap`, `TestPhase1ResourceAdmission`, `TestPhase1SustainedOutput`, `TestPhase1ActivityBackpressure`, `TestPhase1StopKillsGrandchild`, `TestPhase1LogRotation` |
| Agent lifecycle | A crashed daemon doesn't silently duplicate work (ADR 0046) | Not yet | Phase 2 |
| Recovery | An interrupted task has an observable, recoverable state (ADR 0046) | Not yet | Phase 2 |

## Workspace delivery

Claude Code and Codex share a session inbox. A message waits up to two hours
for the next prompt, tool hook or stop. Only a verified idle destination can
receive a wake. A busy or unverified agent stays queued.

Predicted conflicts appear only at the next prompt. They never wake an
agent or hold a turn open. A new file set or a different peer merits a new
note. Line-number changes alone do not. Each branch's changes are measured
from its own merge-base with the landing target. If the target changed
the same files, the stale branch gets a separate warning once per target tip.

| Workspace | Idle wake |
|---|---|
| herdr | Verified session and pane, locally or via a saved machine |
| Orca | Verified terminal on the local or named paired server |
| T3 Code | Verified local thread |
| VS Code terminal | Queued until the agent next acts |
| Terminal.app, iTerm and other terminals | Queued until the agent next acts |
| Unknown | Queued until the agent next acts |

Without a provider session ID, Memro asks Orca to confirm a live, writable
terminal running the expected agent in this checkout. Lookup and wake use
the same Orca environment. A pairing code alone stays private and the
message remains queued.

Across all rows, Claude Code reports permission notifications and Codex
0.174 reports tool approvals through `PermissionRequest`. Memro records the
redacted reason without answering. Initial project and hook trust prompts
precede trusted hook execution and cannot be observed this way. Reconnect
with `npx memro-cli connect --client codex` and review changed hooks in
`/hooks`. The workspace matrix in `cli/test/workspace.test.js` checks each row.

## Stuck agents

The server checks each coordination scope every 15 seconds and when an app
reads `GET /coordination/board`. It can see cloud claims and the latest
synced holds from every machine. A local conflict scan would miss remote
waiters and might never run while everyone is idle. Agents can participate
through claims and hooks alone, regardless of who launched them. Offline
machines become visible again after sync.

The board's `stuck` array lists the sessions, waits, resources or task IDs,
and a suggested next step for each finding.

| Finding | When it appears |
|---|---|
| `wait_cycle` | Each agent in a cycle waits for a file or resource held by another member. |
| `task_cycle` | Unfinished tasks depend on each other through `after`. This check runs when the dispatcher tables exist. |
| `idle_hold` | Another agent waits on a holder that has been idle or waiting for you for 15 minutes. Set `MEMRO_STUCK_HOLD_MINUTES` on the server to change this. |
| `unanswered` | A question or approval has waited 10 minutes. Set `MEMRO_STUCK_QUESTION_MINUTES` on the server to change this. The board marks it `needs_human` and queues a note in `inbox/user`. |

A refused claim or a hook waiting for a same-checkout edit counts as a
wait for two minutes. Retries refresh it. The hold must still be live.
A successful retry, release or expiry clears the wait. Advisory holds and
edits allowed in a different checkout never block. A working holder alone
never triggers an inactivity warning.

Each involved session gets one inbox note per finding at its next prompt,
within the usual two-hour delivery window. Repeated scans share a notice ID.
Advice never starts a turn, holds Stop open, releases a resource, changes a
task or answers an approval. Use `memro send` to coordinate with the holder.
For cloud resources the holder can use `memro unclaim` when safe. A local
file hold clears when the holder finishes editing.

Covered by the server's `TestStuck*` tests, `cli/test/hook.test.js` and
memrod's `TestStuckAdviceDoesNotStartATurn`.

## Pull request activity

With intent sharing enabled, a hook that observes a GitHub PR change
adds the link to `status.results.prs` and records the latest action in
`results.last_pr`. A fresh action appears as the current step and in
`memro agents`. One inbox event carries the action, canonical URL and
revision fingerprint. The event expires after two hours. Each receiving
session shows a given change once, at a prompt. It does not wake a pane.

Claude Code and Codex use post-tool evidence from GitHub CLI or GitHub
MCP mutations and Git pushes. A relevant operation can trigger a bounded
`gh pr view` lookup. Gemini CLI, Cursor, OpenCode and Antigravity can
compare before and after snapshots when the adapter exposes the command.
No background GitHub polling is required. Missing GitHub CLI access,
unsupported commands, long-running operations and offline delivery can
leave gaps. A push to a branch other than the active one is not reliably
attributable.

Claude Code, Codex, Gemini CLI, OpenCode and Antigravity can receive a
notice in prompt context. Current Cursor, VS Code and Windsurf adapters
cannot inject this prompt notice. VS Code and Windsurf also lack tool
results here. These clients can still use the agent list. A session that
does not run another prompt before expiry can miss the notice.
