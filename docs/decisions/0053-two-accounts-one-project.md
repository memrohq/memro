# 0053. Two accounts on one project
Date: 2026-12-23 · Status: Accepted · Builds on 0038, 0041, 0045, 0047, 0051

## Context

ADR 0045 shares coordination under `team:<tenant id>`. The memory sharing
policy does not filter the board. Two members can miss an overlap when
one claims `memrohq/memro/cli/src/hook.js` and the other claims
`memro/cli/src/hook.js`. Matching on the last repo component alone would
also join unrelated forks.

## Decision (accepted 2026-12-23)

Each person connects with their own team key. Within the team, partition
coordination by an authorised project ID. Bind the project to a canonical
repository identity (host, owner and repo) and approved aliases. Validate
that binding and membership on reads, writes, sync and subscriptions.
A client-supplied slug or `repo_id` alone grants nothing.

Keep personal keys, other organisations and tenant end users isolated.
Projects start private. When an owner or admin enables sharing, the team
sees lifecycle status and the repo-relative paths needed for overlap
detection. Task text, commands and local paths stay private unless the
owner opts in to sharing them.

Disable unfiltered team reads for migrated projects.
Exclude legacy rows until a fresh report establishes their scope.
On removal, end subscriptions and let leases expire. Never replay queued
team writes into personal scope.

- **Status.** Show member, agent, state and freshness by default. Key a
  session by person, agent, machine and run within the project. Filter
  history and live updates alike. Transcripts and inbox contents stay
  private. Share branch, changed ranges and PRs only with consent. With
  `share_intents: false`, limit status reports to lifecycle fields.
- **Claims and plans.** Share the holder, mode, expiry and repo-relative
  paths needed for overlaps. Explain this before enabling sharing.
  Keep intent text local by default. Plans remain advisory. A local
  coordinator can enforce a hold in the same checkout. Separate
  machines receive warnings (ADR 0047).

## Alternatives considered

Stripping the first path segment everywhere would corrupt ordinary
directories and resources such as `agents/`, `plans/` and `inbox/`.

## Consequences

Resolve a file's repo prefix against the selected project's aliases.
Both examples become `cli/src/hook.js` inside that project. Resolve local
paths against the Git root first, normalise separators and Windows drive
case, preserve Git path case and reject escapes or ambiguous aliases.
Keep typed repo-relative paths intact. Use the same key for folder
overlap, claim, heartbeat, check, release, handoff, plan paths and
changed files. Test both spellings across accounts and the same slug
in another organisation.
