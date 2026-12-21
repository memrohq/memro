# 0047. Advisory-first coordination with risk-based enforcement
Date: 2026-12-22 · Status: Accepted, step 1 built · Builds on 0019, 0038, 0040, 0045

## Context

Worktrees isolate agents' files and move every collision to merge time, and
a clean merge can still break behaviour: in the settings benchmark (#185),
plain worktrees merged cleanly and broke the combined test 2 of 2 times.
Locking every file before every edit would fix collisions by giving up
parallelism: 30 agents would wait for each other.

Today Memro already:
- claims files automatically when agents edit them;
- warns across machines (ADR 0038);
- predicts conflicts from changed lines (#180);
- holds `memro plan` claims on folders;
- lands one branch at a time with `memro land`.

The one strict rule is two agents editing the same file in the same folder,
because there they share the file on disk.

## Decision

Agents never ask Memro whether they may code. They tell Memro what they are
doing, and Memro tells them what they need to know. Enforcement grows with
risk, and the final safety gate is landing, not editing.

1. **Three levels.**
   - **Advisory** (default): proceed; Memro shows overlaps, stale bases, and
     who is working nearby.
   - **Coordinated:** proceed, but name the overlap and tell the other agent.
     Examples: two agents changing the same API or shared config, or two new
     migrations.
   - **Exclusive:** acquire first. Examples: running migrations on a shared
     database, a port, destructive operations on a shared environment, and
     deploys.
2. **Claim modes.** Claims gain a mode:
   - `advisory` (the default for files across checkouts): a warning;
   - `shared`: both may hold it;
   - `exclusive`: the second waits or is refused.

   Resources aren't only files: `port/3000`, `db/local`, `migration/0054`,
   `deploy/staging`. Existing claims keep working unchanged, and the
   same-folder file rule stays strict.
3. **Intents.** `memro plan "<task>"` records the task, the expected files and
   the resources. Active intents are compared, so an overlap reaches the
   second agent before it codes. An intent is a prediction, not a restriction.
4. **Progressive checks.** Planned files are compared first, then actual
   changes as they happen (#180), then `main` moving under an agent (a stale
   base). Agents often touch files they didn't plan to, so actual changes
   always count.
5. **Risk, not noise.** Each overlap gets an explainable score: same file,
   same function, same API, shared resource, `main` changed. Only scores above
   a threshold interrupt. An acknowledged overlap isn't raised again. The
   weights start as rules and are calibrated against real conflict data;
   they aren't probabilities.
6. **`memro land` is the safety gate.** Landing one branch at a time:
   1. fetch the latest `main`;
   2. rebase the branch;
   3. run the project's tests on the combined result;
   4. fast-forward `main` only if they pass, and only if `main` is still the
      commit that was tested (otherwise retry on the new base);
   5. then remove the worktree and branch.

   A failing candidate stays out of `main`.
7. **Where state lives.** The cross-machine authority is Memro Cloud: claims,
   intents and presence, in a team's scope (ADR 0045). memrod handles local
   events and execution (ADR 0046).

## Amended 2026-12-22 (from review, with step 1 built)

- **Claim compatibility, exactly** (built: server, `memro claim`, MCP
  `claim_task` `mode`):

  | Existing \ new | advisory | shared | exclusive |
  |---|---|---|---|
  | advisory | allow | allow | allow (told) |
  | shared | allow | allow | refuse |
  | exclusive | allow (told) | refuse | refuse |

  An advisory hold never stops anything. Exclusive is still a lease (the
  default, so existing claims behave as before); shared and advisory holds
  are intents tagged with their mode (migration 0053). Holds match the exact
  name; machine-local resources carry the machine (`port/3000@laptop`).
  Cloud is authoritative across machines: a disconnected machine never
  decides an exclusive resource is free.
- **Intent, claim and conflict are separate records.** An intent says what an
  agent plans; a claim says what it uses; a conflict is computed from both and
  from actual changes, even when nothing was claimed.
- **Intents are inferred automatically** from the task the hooks already see
  (and the files the agent mentions), marked `inferred`, and updated as the
  task evolves; `memro plan` stays for people and scripts.
- **Two dimensions, not one score:** how likely interference is, and how bad
  it would be. A likely code conflict warns; only critical impact on a shared
  resource (a migration on a shared database, a deploy) requires an exclusive
  claim. Calibrated against real events before any machine-learned scoring.
- **Actual changes from Git diffs** (base commit, branch, added, deleted,
  renamed, modified), debounced, published as metadata only; memrod takes
  this over from the hooks (ADR 0046).
- **Landing is an integration transaction:** a short land lease (not a file
  claim), test the candidate, then move `main` only if it is still the
  commit that was tested (built in #191 with `merge --ff-only`; an
  expected-old-value `update-ref` and an automatic retry are next), with
  tests isolated from shared services where possible.

## Offline (amended 2026-12-22)

A machine that can't reach Memro Cloud **never grants a new exclusive claim
from cached state**: two disconnected machines would both believe they own
the resource. Exclusive and shared resource claims (`memro claim`, MCP
`claim_task`, the `land` lease) go only to the cloud, so offline they fail
closed. File holds stay local by design: strict within one machine, advisory
across machines. Offline, advisory coordination continues with an offline
indicator; a lease that expired can be taken under the server's rules; on
reconnection local state is reconciled and a cached exclusive claim is never
assumed valid.

## Order

| # | Step | Builds on |
|---|---|---|
| 1 | Claim modes (`advisory`, `shared`, `exclusive`) and resource names | Claims API |
| 2 | `memro plan` records intents (task, expected files, resources) | `memro plan` |
| 3 | Intent overlap warnings before coding | Presence, board |
| 4 | Actual changes compared with intents and claims, plus stale-base notices | #180 |
| 5 | Exclusive resource claims for ports, databases, migrations, deploys | Step 1 |
| 6 | `memro land` runs combined tests and validates the exact base | `memro land` |

Step 6 can ship early: it is the one that catches clean-but-broken merges.
It is measured with the settings fixture (#185) at 10 or more runs per setup.

## Alternatives considered

- **Lock every file before editing.** Safe, but serial: 30 agents waiting.
- **Warnings only.** Cheap, but shared resources (a database, a port, a
  deploy) need real exclusion, and warnings become noise without scoring.
- **Rely on Git alone.** Git says whether changes merge, not whether they
  work together.

## Consequences

- The default stays fast: independent agents never wait.
- Landing becomes slower but safe, because tests run on the combined result.
- Every risk shown carries its reason, so agents and people can judge it.
