# Coordination guarantees

What a team can rely on when its agents coordinate through Memro, and how
each is checked. A guarantee is "met" only with a test that would fail
without it.

| Guarantee | What you can trust | Status | Checked by |
|---|---|---|---|
| Claim safety | Two machines can't both acquire the same exclusive resource; an offline machine never grants one (ADR 0047) | Met for cloud claims; one-transaction check pending (marked shortcut) | `TestClaimModes`, server lease tests |
| Shell claims | Quoted script operators and PowerShell here-string bodies are skipped while outer redirects still claim files | Heuristic for dynamic commands | `shell-claims.test.js` |
| Integration safety | `main` is never moved to an untested candidate, or to one tested on a different base (ADR 0047 §6) | Met when a test command is configured | `land.test.js` (combined result, gate from main checkout, main moved, retry) |
| Coordination visibility | Agents hear about relevant changes from other machines and teammates: overlapping changes, plans, and a stale base | Met for line-level overlap; function-level pending | `conflicts.test.js`, `plan.test.js`, `TestTenMembersShareOneProject` |
| Team isolation | A teammate's memory is shared only as the owner's policy says; profile memories and memories saved before joining never are; removal stops access | Met | `team_spaces_integration_test.go` |
| Resource safety | Agent output and logs stay bounded, starts wait for capacity and resources, and stopping an agent cleans up its process group (ADR 0046 Phase 1) | Implemented for memrod launches | `home.test.js`, `TestPhase1SharedCap`, `TestPhase1ResourceAdmission`, `TestPhase1SustainedOutput`, `TestPhase1ActivityBackpressure`, `TestPhase1StopKillsGrandchild`, `TestPhase1LogRotation` |
| Agent lifecycle | A crashed daemon doesn't silently duplicate work (ADR 0046) | Not yet | Phase 2 |
| Recovery | An interrupted task has an observable, recoverable state (ADR 0046) | Not yet | Phase 2 |

## File paths on the board

Hooks started in a subdirectory report untracked files from the entire
checkout. Git supplies the paths relative to the repository root, so an
agent in a subdirectory and a peer on another machine use the same names.
The board receives file paths and line ranges only.

## Shared Git operations

The Git guard adds advice to a shell hook. It keeps any approval request or
denial from the existing worktree and uncommitted-change checks (ADR 0047).
The guard never runs the proposed operation.

- Stash positions move between linked worktrees. Before dropping, popping or
  clearing entries, check `git stash list --format='%gd %H %gs'`. Use
  `git stash apply <verified-hash>` to keep the entry. The hook records
  ownership locally by commit ID and a fingerprint of the reflog message.
  A push needs a matching new entry. Unobserved or ambiguous entries can
  have an unknown owner.
- A force push to another session's branch warns unless a lease is requested.
  Review the remote tip and use `git push --force-with-lease` with an expected
  commit. The guard considers live board holds and recent successful pushes.
  It remembers push destinations for a day in the shared clone. With intent
  sharing enabled, confirmed post-tool pushes can also publish a two-hour
  intent keyed by the repository and a fingerprint of the destination.
  Pre-tool-only clients rely on a changed local tracking reflog on a later push.
- Before a hard reset, whole-tree checkout or restore, or forced clean, check
  who else uses the checkout. Before removing or pruning a worktree or deleting
  a branch, inspect `git worktree list --porcelain` and `git branch --merged`
  and coordinate with the named peer.

Claude Code, Codex and VS Code Copilot receive hook context. Cursor and
Gemini CLI receive native messages. OpenCode requests a warning toast when
available. OpenCode and Antigravity deliver the latest queued warning at
the next prompt. Queued warnings expire after ten minutes. Windsurf has no
shell pre-tool registration. See [adapter support](support.md) for the
fixture coverage and limits.

Advice is best effort. Offline machines can miss a peer. Shell aliases,
dynamic refspecs, concurrent pushes and unavailable reflogs can leave ownership
uncertain. The fixture suite is `cli/test/git-guard.test.js`.

## Workspace delivery

`memro agents` prefers the newest live status for a session. If a file
claim arrives before its status, the CLI can show a local lifecycle sample
up to one minute old, explicitly marked as local. Otherwise it reports
that no recent status is available. Claims alone cannot identify which
hooks an agent installed.

Claude Code and Codex share a session inbox. A message waits up to two hours
for the next prompt, tool hook or stop. Only a verified idle destination can
receive a wake. A busy or unverified agent stays queued.

If prompt coordination fails or exceeds its budget, the prompt proceeds.
A failed request cancels the deadline timer immediately. The hook records
one failure event without the request or error text. Claude Code, Codex
and Gemini CLI can still receive local rule reminders. The current Cursor,
OpenCode, Antigravity, VS Code and Windsurf integrations do not display
these fallback reminders.

Claude Code and Codex receive a predicted conflict at the next eligible
tool hook or user prompt. A denied edit or a request for approval leaves
the warning pending. Other prompt-capable clients receive it at the next
prompt. Predictions never wake an agent or hold a turn open. A change to
the peer, files or affected line ranges warrants a new warning.
Each branch's changes are measured from its own merge-base with the landing
target. If the target changed the same files, the stale branch gets a separate warning once per target tip.

For cross-machine file ranges, an explicit `branch.<name>.memro.base`
takes precedence. A topic branch tracking the remote default branch uses
that base before the primary checkout. This keeps unrelated history out of
the file list when the primary checkout is on an older feature branch.

| Workspace | Idle wake |
|---|---|
| Herdr | Verified session and pane on the receiving machine or through a saved machine |
| Orca | Verified terminal on the local or named paired server |
| T3 Code | Verified local thread |
| Codex or Claude Code started with `memro run … --listen` | Takes the next message as a turn while idle, including in PowerShell, Command Prompt and regular terminals |
| Unmanaged shells and editor terminals | Queued until the next supported hook |
| Unknown | Queued until the agent next acts |

For a [terminal listener](quickstart.md#work-with-agents), use the printed session ID and keep the process running. A queued message does not mean the agent started a turn. Agents waiting for permission still need a human response.

Without a provider session ID, Memro asks Orca to confirm a live, writable
terminal running the expected agent in this checkout. Lookup and wake use
the same Orca environment. A pairing code alone stays private and the
message remains queued.

Hooks can run under a new shell on each invocation. The coordinator waits
for two observations of the same parent at least one second apart before
using its exit as evidence of a crash. An explicit agent PID is usable
immediately. A permission error leaves the status unchanged. Sessions
without a stable process rely on lifecycle events and lease expiration.

Across all rows, Claude Code reports permission notifications and Codex
0.174 reports tool approvals through `PermissionRequest`. Memro records the
redacted reason without answering. Initial project and hook trust prompts
precede trusted hook execution and cannot be observed this way. Reconnect
with `npx memro-cli@latest connect --client codex` and review changed hooks in
`/hooks`. The workspace matrix in `cli/test/workspace.test.js` checks each row.

## Changed symbols in committed work

The CLI exposes `changedSymbols(cwd, { base, head })` for a committed
branch. Pass the landing target as `base` (default `main`) and the branch
as `head` (default `HEAD`). It compares the merge base with the pinned
head commit and ignores unstaged, staged and unrelated upstream changes.
Passing both `mergeBase` and `head` as commit IDs lets a cache hit skip Git.
This phase provides local extraction only. It does not publish symbols or
change which operations warn or block.

Each result gives a repository-relative `file`, `name`, `kind`, change
reasons in `changes` and a `contract_changed` flag. Methods include an
`owner`. Additions, removals, moves, renames, visibility changes and
changes to declared parameters, return types or type shapes affect the
contract. A body-only edit does not. An unambiguous same-file rename
retains `previous_name`. Ambiguous matches are additions and removals.

The bundled JavaScript/TypeScript, Go and Python parsers compare declaration
tokens. They do not infer types or resolve imports. Dynamic exports, generated
members and simultaneous renames and rewrites may be missed. Other languages
use function names from Git hunk headers where available and report
`contract_changed: null` because the signature is unknown.

The scan defaults to 1.5 seconds and accepts an earlier absolute `deadline`
in milliseconds. It examines up to 100 changed files, skips binary and
oversized source blobs (over 256 KiB) and caps each Git result at 4 MiB.
An unavailable or timed-out scan returns an empty list. This is advisory
and cannot establish that a merge is safe. Only symbol metadata is cached
in versioned directories under `~/.memro/symbols/`, keyed by merge base and head.

## Symbols used by committed changes

`usedSymbols(cwd, { base, head })` examines the added side of each diff
hunk. It uses the same pinned commits, deadline and limits as
`changedSymbols`, with a separate cache entry. Staged, unstaged and
untracked edits are excluded so both analyses describe the same snapshot.
Imports, parameter names and local bindings on unchanged lines still
inform resolution. A new import counts even before its first call.

Rows contain the caller's repository-relative `file`, one-based `line`,
`name`, and `kind` (`import`, `call`, `type`, `field` or `reference`).
When available, `defined_in` identifies a different file in the same
commit. For example, a new call to `login(user)` in `api/session.ts`
can resolve through an existing import to `auth/login.ts`.

JavaScript and TypeScript use relative module paths, including index
files. For named imports, the scanner inspects up to 32 modules for one
explicit re-export. If the caller imports `signIn` from an index that says
`export { login as signIn } from "./login"`, the use points to `login` in
the underlying module. Python uses relative and repository-root imports. Go uses the
nearest committed `go.mod` and indexes unique declarations in the
referenced packages, up to 100 candidate Go files per scan. Resolution
uses Git objects and does not load or execute repository code.

This is a syntax-based estimate. Dynamic imports, wildcard exports, longer re-export chains,
build tags, complex shadowing and inferred receiver types can be missed.
An unresolved use omits `defined_in`. Name matches alone are advisory.
The extractor does not publish these rows or enforce a merge decision.

## Active checkout on the board

The most recent reported edit or Git invocation selects the checkout used
for branch, repository and changed files. A prompt, read or stop keeps it.
The status field `other_checkouts` lists up to eight other touched roots
as path@machine tags in recency order. The pane's directory still identifies
the terminal. With intent sharing disabled neither list nor checkout is sent.

The hook uses tool directories, edit paths and literal Git directories
including chained `-C` options. It cannot infer paths hidden in scripts.
Pre-tool-only clients can report an intended edit even if it later fails.
Windsurf provides lifecycle events only, so its card uses the supplied
workspace directory.

## Hook version

Each new status v1 report includes `hook`, the installed CLI package version
followed by `+` and the first 12 lowercase hexadecimal digits of the installed
hook's SHA-256 digest. Installation normalizes line endings to LF and writes
`hook-version.json` next to the script. Hooks read this stamp without running
Git or contacting a service. Missing or invalid metadata yields `unknown`.
Older senders may omit the field. Compare known values with the expected
build to identify machines needing a reinstall. The stamp describes the
last installation and does not detect subsequent manual edits.

Most CLI commands check an existing installation
against the bundled runtime. Automatic updates and coordinator restarts require
a strictly higher SemVer version. Build metadata and hook digests do not affect
precedence, so switching between a checkout and a published CLI at the same
version leaves the installation running. Explicit `memro connect` can reinstall
at the same version without restarting the coordinator. An unstamped legacy
install can upgrade. A newer installed release or an unreadable stamp is left
alone. The updater takes an exclusive lock, replaces each file by rename and
writes the stamp last. It downloads nothing and leaves client registration
and settings alone.
Set `MEMRO_AUTO_UPDATE=0` or put `"auto_update_hooks": false` in
`~/.memro/local.json` to disable automatic updates.

`memro --version` reads local metadata only. The coordinator build is the last
one recorded at startup. `memro update --check` queries npm and caches its
answer without installing anything. `memro update` verifies the global npm
package after installation and runs the same guarded hook upgrade in a fresh
process. Both npm operations require `--yes` in offline mode.

The installed local coordinator checks the stamp once a second. It waits for
open requests, sync batches and conflict scans to finish, saves outstanding
leases and events, closes the listener and starts the replacement on the same
port. A failed snapshot delays restart. A coordinator predating this check
cannot report whether it is idle. The CLI warns on upgrade so the operator
can restart it once when idle. No automatic update kills a process by PID.

With intent sharing disabled, the lifecycle report retains the platform
and hook version. It omits tasks, paths, commands and summaries.

## File holds without a status report

A file lease can remain after a hook stops reporting or synced presence
expires. For MCP claims that pass through the coordination hook, the hook
adds a hostname tag to the intent. A failed status write can retry on the
next MCP claim or heartbeat. Hooks never delay a claim waiting for a retry.

`memro agents` uses the hold's reported machine or checkout host when the
session has no card. It still says "no recent hook status". A hold alone
does not count as a reporting agent in `memro machines`. Clients without
a coordination hook can leave holds with no machine information.

## Status freshness

A prompt replaces the task and clears the previous step. A tool that
exposes its current plan can also update the task. While a session is
working, hooks sample ordinary tool activity at ten-second intervals.
The first concrete step, state changes, PR mutations and test outcomes
can update immediately. The existing Git snapshot can lag by up to
30 seconds. The local coordinator batches these updates and preserves
the status when taking over a cloud lease.

Updates require a hook event and connectivity. A long command without
events does not generate synthetic activity. A tool that supplies no
post-tool result cannot report a PR URL or a completed test through this
path. Claude Code, Codex, Gemini CLI, OpenCode, VS Code Copilot and
Antigravity register shell completion events. Gemini reports an unknown
test outcome if its output contains neither an error nor a recognizable
exit code. Cursor has pre-tool events only. Windsurf reports lifecycle
events only. Memro does not poll GitHub for PRs opened in other sessions.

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
| `wait_cycle` | A cycle includes a wait for a live hold. Named sessions on queued or blocked tasks can also wait through `after` dependencies. |
| `long_wait` | A resource wait has lasted at least one minute within the current two-minute window. A cycle or inactive holder takes precedence. |
| `task_cycle` | Unfinished tasks depend on each other through `after`. This check runs when the dispatcher tables exist. |
| `idle_hold` | Another agent waits on a holder that has been idle or waiting for you for 15 minutes. Set `MEMRO_STUCK_HOLD_MINUTES` on the server to change this. |
| `unanswered` | A question or approval has waited 10 minutes. Set `MEMRO_STUCK_QUESTION_MINUTES` on the server to change this. The board marks it `needs_human` and queues a note in `inbox/user`. |

A refused claim or a hook waiting for a same-checkout edit counts as a
wait for two minutes. Retries refresh it. The hold must still be live.
A successful retry, release or expiry clears the wait. Advisory holds and
edits allowed in a different checkout never block. A working holder alone
never triggers an inactivity warning.

For cycles, long waits and inactive holders, each entry in `stuck` has
`needs_human` set and a `waiting_reason` naming the participants. A session
waiting outside a cycle does not become part of it. The board preserves
each agent's own status and any outstanding approval.

The long-wait timer starts at the earliest observed refusal in the current
window against the same live blocker. A retry keeps the wait visible.
Long waits appear on board reads only. Other findings send each involved
session one inbox note at its next prompt within the usual two-hour
delivery window. Repeated scans share a notice ID.
Advice never starts a turn, holds Stop open, releases a resource, changes a
task or answers an approval. Use `memro send` to coordinate with the holder.
For cloud resources the holder can use `memro unclaim` when safe. A local
file hold clears when the holder finishes editing.

Covered by the server's `TestStuck*` and `TestDeadlock*` tests, `cli/test/hook.test.js` and
memrod's `TestStuckAdviceDoesNotStartATurn`.

## Pull request activity

With intent sharing enabled, a hook that observes a GitHub PR change
records the latest action in `results.last_pr`. Only PRs the session opened,
pushed to or merged enter `status.results.prs`. It retains ten unique links,
most recent action first. Viewing a PR, pasting a link or editing metadata
does not add a link. Older unverified lists clear on the next status report.
A fresh action appears as the current step and in
`memro agents`. One inbox event carries the action, canonical URL and
revision fingerprint. The event expires after two hours. Each receiving
session shows a given change once, at a prompt. It does not wake a pane.

Recognized GitHub CLI and MCP mutations and Git pushes can produce
post-tool evidence. A relevant operation can trigger a bounded
`gh pr view` lookup. Cursor, Gemini CLI, OpenCode and Antigravity can
compare snapshots when the adapter exposes the command but omits a result.
A reported failure cancels the pending notice.
No background GitHub polling is required. Missing GitHub CLI access,
unsupported commands, long-running operations and offline delivery can
leave gaps. A push to a branch other than the active one is not reliably
attributable.

Claude Code, Codex, VS Code Copilot, Gemini CLI, OpenCode and Antigravity
can receive a notice in prompt context. Cursor and Windsurf cannot inject
this prompt notice. These clients can still use the agent list. A session that
does not run another prompt before expiry can miss the notice.
