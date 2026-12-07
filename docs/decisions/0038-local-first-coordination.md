# 0038. Local-first coordination: strict on one machine, advisory across machines
Date: 2026-12-07 · Status: Accepted

## Context
Every claim, status change and conflict event went to the cloud (ADR 0019).
One person running 1,000 agents sends about 50 requests a second, as much as
hundreds of ordinary accounts, and each claim paid a round trip to the server
(hundreds of milliseconds from far away). Tools that run agents locally
(herdr, Orca, T3 Code) cost their makers nothing per agent, but they don't
coordinate at all.

Agents can only overwrite each other's work inside one checkout, because only
there do they share files on disk. Agents in other worktrees, on other machines
or on other people's laptops each have their own copy; their conflicts surface
later, at merge time, as conflicts or duplicate work.

## Decision
- **One checkout, strict and local.** A local coordinator (`cli/src/local.js`,
  installed as `~/.memro/hooks/memro-local.mjs`, Node built-ins only) holds the
  machine's claims in memory on 127.0.0.1 and speaks the hook's subset of
  `/coordination/*`, with the same overlap rules as the server. Calls need the
  token in `~/.memro/local.json` (mode 0600), so web pages can't reach it.
- **Hooks use it by default.** `npx memro-cli connect` enables `enabled`; hooks
  then send claims, releases, handoffs, the board and events to it, start it
  when it isn't running (one per machine: a second copy finds the port taken
  and exits), and fall back to the cloud if it isn't up within ~1.5 s. Rules,
  search and memory still go to the cloud. Existing installs with no setting
  migrate once on the next hook run with a one-line note; `memro local off`
  remains an explicit opt-out.
- **Across machines, advisory, with adaptive sync.** In batch mode, every 2 s
  after a change and every 10 s as a heartbeat, the coordinator sends one
  `POST /coordination/sync`: everything it holds (including agent statuses) and
  its queued events. The server replaces that machine's rows in
  `coordination_presence` (migrations 0044, 0050, 0051), records the events, pushes
  phones for waiting agents (deduped as before), and answers with other
  machines' presence, cloud leases and inbox messages. A stable hash of the
  normalized origin remote identifies a repository across checkout paths. A
  same-repo peer switches sync to fast mode (about 250 ms) and `/coordination/stream`
  wakes the coordinator when the board changes. Five minutes without a peer
  returns it to batch mode. `memro local status` and the agent board show mode.
  A machine silent for 30 s drops out.
- **Warnings, not locks, between machines.** A claim on a file another machine
  holds is granted with `elsewhere`, and the hook tells the agent to expect a
  merge conflict. The hook also sends the other session one inbox notice per
  file pair per hour, recorded as a conflict-pair event. Commit and push checks
  compare their paths with cross-checkout holds and active branches, and warn
  with branch names and shared paths. Cloud claims (MCP tools, machines without
  a coordinator) get `elsewhere` from presence the same way.
- **Privacy.** `npx memro-cli local share off` (`share_intents: false` in
  `local.json`) sends only the checkout tag, not what the agent is doing; file
  paths always sync, since they are what other machines need.
- **Offline reconciliation.** The coordinator keeps claims and events on disk
  while offline. When connectivity returns, overlapping live claims with the
  same repo identity use the existing deduplicated conflict-pair path; both
  sessions receive an inbox notice. Notices remain advisory across machines.

## Measured (2026-11-29, one Mac)
1,000 sessions claiming 6 files each, all at once (5 own, 1 of 20 shared):
- Cloud server, after ADR 0019 §12: 620–720 claims/s, p99 2.2–2.4 s.
- Local coordinator: 4,200–4,600 claims/s, p99 0.36–0.39 s, no errors, and
  no request to the server per claim. Holds are indexed by path and folder,
  so a claim costs one lookup per folder level; a 4,096-connection backlog
  and the hook's retries keep a burst from dropping claims.

## Consequences
- Claims on one machine take milliseconds and cost the server nothing; the
  server's load grows with machines (one sync every 2–10 s), not with agents.
- The board, apps and pushes still see every machine, a few seconds late.
- Two machines can edit the same file at once by design; the merge queue and
  conflict prediction are where that is handled.
- While the coordinator starts, or if it can't, a claim can go to the cloud
  instead. On start the coordinator takes over this machine's cloud claims
  (those whose checkout tag names this host) and releases the cloud copies, so
  each file ends up held in one place.
- Claims survive a restart: the coordinator saves them to
  `~/.memro/local-state.json` shortly after each change and on shutdown.
- Checked end to end in CI (`cli/e2e/local-coordination.mjs`): three machines
  with the installed hook against a real server, covering strict locks on one
  machine, warnings across machines, events, restarts and the start-up takeover.

## Adaptive-sync request-rate sample (2026-12-07, Windows local API)

`node cli/bench/local-sync-requests.mjs` ran one machine with four agents, each
making ten claim/release edit cycles per minute. The agents' cycles were
synchronized to represent bursts. Direct cloud coordination would issue 80
claim/release requests per minute. The local coordinator sent 11 batched sync
requests in the measured minute (86.3% fewer requests). This is a synthetic
claims-only sample with a local fake API; status and memory requests are not
included, and real multi-machine load can differ.

The three-machine local API E2E in the same run measured the different-repo
batch claim at 2.1 s and the same-repo fast claim at 265 ms, from submission to
the peer coordinator's board. Both stayed within the 12 s and 1 s targets.
