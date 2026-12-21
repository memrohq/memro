# 0046. memrod as the per-machine agent runtime
Date: 2026-12-22 · Status: Proposed · Builds on 0038, 0039, 0040

## Context

`memro run` (ADR 0039) put memrod, a Go binary, in charge of one agent at a
time: it drives the user's own Claude Code or Codex headlessly in a worktree
and turns permission prompts into "waiting for you". Everything else on the
machine is still separate processes: a Node local coordinator, hooks spawned
on every tool call, and agents started by hand in terminals, herdr or tmux.

On 2026-12-21 that showed its limits on one Mac: about 95 agent sessions
(2 alive), a conflict scan running Git for every pair every 5 s, a 716 MB log,
a load average above 50, and hooks timing out. Nothing bounded how many
agents ran, how much they printed, or what a dead one left behind.

The decision against building a terminal (2026-12-02) stands: herdr, tmux,
T3 Code and Orca stay the places people watch agents.

## Decision

memrod becomes the **agent runtime** for its machine. It owns the lifecycle
of the agents it starts. Memro Cloud stays the control plane for teams,
memory and coordination, and the coding agents are interchangeable workers.

```
Memro Cloud (control plane): organisations, teams, memory, coordination
        │  sync (ADR 0038)
memrod (one per machine, launchd / systemd)
  scheduler · supervisor · coordinator · approvals
        │  Agent Runtime API (local socket)
  adapters: Claude Code · Codex · Gemini CLI · OpenCode
        │
  worktrees · process groups · resource limits
        │  optional UI adapters
  herdr · tmux · the Memro apps
```

1. **Lifecycle.** Every agent has an explicit state, persisted on each
   transition:
   - Queued, Starting, Running, WaitingApproval;
   - Completed, Failed, Recovering, Stopping, Stopped.

   The stored record holds:
   - the agent and task ids;
   - the adapter and the provider's session id;
   - the worktree and branch;
   - the state and last activity;
   - pending approvals;
   - resource use;
   - the last error and the recovery count.

   A restarted process is not a recovered session. memrod resumes only
   through the provider's session id. When a provider can't resume, it says
   so; it never silently starts a duplicate agent. Starting a task takes an
   idempotency key, so a daemon crash can't run it twice.
2. **Adapters are replaceable.** The runtime speaks to agents through
   adapters (headless protocols: `claude -p` stream-json, `codex app-server`;
   a PTY only as a fallback) and never depends on herdr, tmux or T3 Code.
   Those stay optional UI adapters.
3. **Security.** The runtime listens only on a local socket:
   - its owner and mode (0600) are checked, and clients authenticate;
   - one agent can't read another's state;
   - credentials never reach logs or saved output;
   - terminal output stays on the machine (ADR 0039/0043).

   Worktrees prevent Git collisions, not malicious file access. Filesystem
   restriction is a separate, later layer (gVisor in hosted workspaces,
   ADR 0015).

## Phases

The order puts stability first. None of this goes ahead of team spaces
(ADR 0045) or the feature freeze.

| Phase | Work | Why |
|---|---|---|
| 1. Stabilize | Concurrency cap with **resource-aware** scheduling (queue tasks when RAM or CPU is short, not just at a count), bounded output and backpressure, process-group cleanup, resource monitoring | Stops the overload seen on 2026-12-21 |
| 2. Reliable | Durable state, crash recovery, session resume, chaos tests with fake agents (crash, hang, output flood, reboot) | Survives crashes and reboots without duplicates |
| 3. Unify coordination | The local coordinator moves into memrod; event-driven conflict detection (#180) and `memro land` run there | Fewer hook-spawned processes, one place for claims |
| 4. Compatibility | More native adapters (Gemini CLI, OpenCode), herdr and tmux UI adapters | Fits existing workflows |

## Phase 1 acceptance criteria (amended 2026-12-22)

Phase 1 is done when each of these holds, under the chaos tests (crash, hang,
output flood, reboot), and not before:

| Capability | Done when |
|---|---|
| Concurrency | The configured agent limit is never exceeded |
| Resource awareness | A start is admitted only when free RAM and CPU allow it, using each adapter's own estimate (a Claude session and a local-model OpenCode session differ) |
| Backpressure | Output buffers stay bounded under sustained output; lifecycle events, permission requests, exit status and errors are never dropped; streamed output beyond the bound is truncated with an explicit marker |
| Process cleanup | Stopping an agent ends its whole process tree, grandchildren included |
| Logging | Rotation and retention keep disk use bounded |

`memro status` says why a task is waiting ("waiting for memory", "waiting
for capacity"), with active and queued agents, free memory and CPU load.
Nothing else (resume, coordinator move, adapters) belongs to Phase 1.

## Alternatives considered

- **A terminal multiplexer of our own.** Rejected on 2026-12-02; people
  already have one they like.
- **Keep hooks plus a Node coordinator.** Works for a few agents. It doesn't
  bound load, and it can't recover an agent after a crash.
- **Our own agent loop.** It would compete with the tools Memro coordinates.

## Consequences

- One daemon per machine owns agents it starts; agents started by hand keep
  working through hooks as today.
- The local coordinator's protocol (ADR 0038) is kept, so hooks and the
  apps don't change when it moves into memrod.
- Phase 1 alone fixes the overload class of incident.
