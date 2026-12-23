# 0054. Integration agent, merge queue and push relay
Date: 2026-12-24 · Status: Proposed · Builds on 0046, 0047, 0048, 0050, 0051, 0053

## Context

On 2026-12-23 the coordinator ordered stacked PRs, retargeted their bases
and asked agents to rebase after each merge. Agents without GitHub access
sent Git bundles for the coordinator to import, push and open as PRs.

## Decision

**Order the queue.** Queue PRs by project, repository and target branch.
Honour task dependencies and stacked PR bases first. Flag cycles for review.
Use shared file claims and `changed_symbols` and `used_symbols` (#286-#288)
to group overlapping PRs. Test contract changes before their callers and
break ties by queue age. Treat missing or private data as unknown (ADR 0053).
Explain the order on the board. Never block edits on a predicted overlap.

**Refresh the stack.** After each merge the integration agent retargets
direct children and automatically rebases dependents in disposable
worktrees, replaying only each PR's own commits. Resolve only allowlisted
cases such as independent additions to `HOOK_MODULES` that preserve existing
entries and order. Otherwise pause that stack and show an authorised
reviewer the conflicting hunks from the base and both branches. Rerun
affected tests and required checks on the combined result. Run the full
land suite if impact is unclear.

**Relay publication.** The sandbox requests a push or PR by command ID,
bundle digest, repository, base, head, destination and expected remote tip.
An authorised runner (memrod or #309) verifies bundle ancestry, project
access, branch naming and target policy. It scans outgoing commits and PR
text for secrets and obtains human approval when required. Only after all
checks pass may it push or open the PR. Rewrites require an explicit
`--force-with-lease` pinned to the expected tip. Only the runner holds the
scoped GitHub credential. It never enters the sandbox, tests or logs.
Record the SHA or PR URL and reconcile retries by command ID (ADR 0050).

**Gate every merge.** Merge one PR at a time under repository protections.
Without configured human approval, leave it queued. The reviewer must be
the run owner or a named per-run delegate permitted by ADR 0051. Recheck
authority, passing checks and approval against the tested head and target
tip. If either moves, retest and seek fresh approval. Publication consent
and ADR 0048's `review: none` cannot authorise a merge.

## Alternatives considered

Manual relay keeps the coordinator on every push. Giving each sandbox a
GitHub credential exposes it to repository code. Arrival order ignores dependencies.

## Consequences

Independent stacks can proceed while a person resolves a conflict. Repeated
rebases cost CI time and can invalidate reviews.

## Open questions

- Which branch prefixes may the runner publish without asking each time?
- Should the first release resolve additive list conflicts or only suggest the patch?
