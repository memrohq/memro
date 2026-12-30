# 0041. Structured, local-first agent status and retained board history
Date: 2026-12-07 · Status: Proposed

## Context

The agent board used a free-text lease intent. Clients decoded that text
differently, task labels went stale, local coordinator releases erased finished
cards, and a herdr pane identifier could be inherited by child agents. These
failures made the board unreliable across terminals and tools.

## Decision

Keep the existing lease intent as a legacy label and store a versioned JSON
`status` object on every `agents/<session>` lease. The v1 fields cover lifecycle
state, timestamps, tool and machine, generic workspace adapter data, task and
current step, results, summary, conflicts, and content-free changed line ranges.
Clients read the structured object first and keep the legacy parser as fallback.

The local coordinator uses tool activity and process liveness to detect dead
working agents. It retains terminal cards for seven days and syncs them as
history records. Status refreshes travel over UTF-8 JSON. With `share_intents`
off, status sync contains lifecycle state only; paths, commands and summaries
stay on the machine.

Workspace identity is adapter-neutral: `herdr`, `orca`, `t3`, `terminal`,
`vscode`, or `unknown`, with an id and a verification flag. Wake actions require
a verified session match; without one, the message stays in the inbox for the
next prompt or stop event.

### Herdr discovery and wake

On Windows, macOS and Linux the hook can query Herdr even when the agent
filters out `HERDR_*`. It matches one native session using the same short ID
as the inbox, including hashed Codex and OpenCode IDs. The lookup has a
180 ms budget. A failed lookup leaves the inbox usable. An older lease with
only a checkout can be resolved at send time for a 12-digit hash if the
live agent type and session agree.

For Codex without a native ID, the hook needs a unique terminal, matching
directory and a foreground PID that launched the hook. POSIX shell wrappers
can be checked with a bounded parent lookup. Windows supports a direct
parent. An unrecognized wrapper, missing process data or multiple candidates
leaves the message queued. Directory and inherited pane alone cannot prove
identity. Before prompting, the sender rechecks the native identity or the
recorded terminal, PID and directory. A conflicting native ID always wins
over process evidence and prevents the wake.

Remote wake needs an enabled Herdr machine profile and one matching route.
The sender rechecks the selected machine and never retries a failed prompt
on a second machine. Herdr lists and prompts in separate operations, so a
pane can still close between them. Only a generic wake goes to the terminal.
The message stays in the addressed session's inbox. A client needs working
coordination hooks and a Herdr identity for immediate wake. Clients with
only MCP access cannot publish a pane automatically.

## Committed symbols (2026-12-24)

Status v1 optionally carries two lists alongside `changed_files`. They use
the same sharing preference and selected merge base. They describe committed
work at the sampled HEAD. Staged, unstaged and untracked edits can appear in
`changed_files` before they appear in either symbol list.

- `changed_symbols` contains `name`, `kind`, `file` and `contract_changed`.
  The flag is true for a contract change, false for a body-only edit and null
  when only a Git hunk header identified the symbol.
- `used_symbols` contains `name` and, when resolved, `file` for the definition.
  An unresolved reference carries just its name. The caller path is excluded.
- Optional `symbol_snapshot` identifies the pinned HEAD used for a cached
  scan. It is the first 32 lowercase hexadecimal characters of SHA-256 over
  the UTF-8 string `memro-symbols-v1:` followed by the full Git object ID.
  Matching snapshots skip cross-branch symbol warnings. File claims and
  uncommitted edits remain independent. Missing or invalid IDs keep the
  existing branch comparison.

Paths are relative to the repository root with forward slashes. The sender
allows only these fields. It excludes source, signatures, arguments, diffs
and local checkout paths. Repeated references to one name and definition
file count once. Definitions are distinct by name, kind and file. A known
contract change wins when several definitions share that identity.

A changed declaration may include `contract_id`, the first 32 lowercase hex
digits of SHA-256 over a versioned JSON array of path, kind, name, owner,
visibility, parameters, result, shape and modifiers. Version 6 includes Go
receiver pointer and type parameter bindings, JavaScript generator and
private markers, the distinction between arrow and function expressions,
and Python decorators in the modifiers. Class shapes include constructor
signatures. TypeScript function declarations retain callable return types.
Bodies and receiver variable names are omitted.
When both branches report the same unambiguous declaration at the same
path, the board skips that caller warning. Missing or malformed IDs retain
the warning. This hint never grants permission or changes file claims.

Each list retains at most 200 distinct entries. `changed_symbols_dropped`
and `used_symbols_dropped` count additional distinct entries independently.
With `share_intents: false`, neither the lists nor the counts are sent,
including coordinator history. The snapshot is also withheld. Older clients
can ignore these optional fields.

A hook reads a bounded cache keyed by the merge base and head commit IDs.
On a miss a working agent schedules a detached local worker. The worker has
a shared 1.5-second budget for both scans and never renews a status lease.
The hook sends its status immediately without symbol fields. The next normal
refresh includes a ready result. Missing fields mean unavailable or private,
while empty lists mean the scan found no symbols. The board shows the counts
of reported entries, known contract changes and any omitted entries.

## Alternatives considered

- Continue parsing the legacy status string: rejected because delimiters and
  tags are not a stable data format.
- Keep finished cards only in the desktop client: rejected because a client
  restart or another device would lose history.
- Treat a pane id or terminal environment variable as proof of session
  identity: rejected because child processes inherit those values.

## Consequences

Older clients continue to read `reason`; new clients use `status`. Server
migrations add JSONB status and deduplicated lifecycle notices. Local history is
bounded to seven days. A workspace without verified session identity supports
status and inbox delivery but does not expose wake actions.

### Account views and diagnostics

The CLI derives `machines` and `agents` from the account's active leases and
synced presence in one request. Both views use the same session reconciliation.
Only agent leases count toward machine totals. The latest heartbeat is a board
observation, which may come from a coordinator. Age alone does not establish
a crash or outage. Local fallback states are labeled and stay out of totals.

The CLI compares reported `status.hook` builds with the packaged version and,
when available, its expected hash. An older release is out of date. A different
hash at the same release indicates a different build without implying which
one is newer. Missing metadata is unverified. There is no durable inventory
of signed-in devices. Once the last lease disappears, so does the host.

Doctor creates a unique 30-second `agents/doctor:<uuid>` lease through the
configured write path, verifies the same session, host and lifecycle fields
from the account API, and releases it even on a failed read. Both CLI views
exclude probes. The check carries no task text, user files or command output.

### Event order

Hooks run as separate processes, so a tool's `working` can arrive after the
turn ended. `status.event_at_ms` is when the event happened. The hook, the
local coordinator and `POST /coordination/claim` ignore a status older than
the recorded one for the same session and machine, including after its lease was
released or expired. At the same instant, a turn that ended beats `working`.
The server answers such a claim with `granted: true, ignored: true` and
changes nothing. Statuses without a stamp keep arrival order. So does one
recorded more than five minutes ahead of the server, because that clock was wrong.

Machine syncs replace the machine's whole snapshot, which its coordinator has
already ordered. They are not compared again on the server.
