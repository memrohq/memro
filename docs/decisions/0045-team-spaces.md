# 0045. Team spaces: teammates share repo memory and coordination
Date: 2026-12-21 · Status: Accepted, built (server 1a–1c, dashboard, connect) · Builds on 0019, 0026, 0038, 0044

## Context

Memro promises "same rules, same context, in every agent", but only within
one account. Two people who each sign up get separate accounts, and nothing
crosses between them:

- **Memory.** Every read filters by `agent_id` (about 27 queries in `store`
  and `engine`). `visibility` only filters an agent's own memories and never
  grants another agent a read.
- **Coordination.** The scope key (`store.CoordinationScopeKey`) is the
  tenant, else the user, else the agent. Self-signup users sit in the default
  tenant, so each person gets `user:<id>`, and their agents never see each
  other's claims, board or inbox.
- **Organisations** (ADR 0026) already have members, roles, email invites and
  a seat limit (`max_members`, ADR 0028), but membership grants management
  and usage only, never memory.

Today the only way to share is to give a teammate your API key. That loses
any record of who saved what, and the only way to revoke one person is to
rotate the key for everyone.

## Decision

A team is an organisation. Members keep their own accounts and keys, and
repo memory and coordination are shared inside the team.

1. **Joining.** An owner or admin invites by email (existing flow). An
   accepted member creates a key *for the team* from the dashboard, or picks
   the team in `npx memro-cli connect` ("Personal" or a team name). Schema:
   `api_keys.team_id UUID NULL REFERENCES tenants(id)`. NULL means a personal
   key, which behaves exactly as today.
2. **Membership is checked on every request.** A team key resolves to the
   member's own agent plus `Agent.TeamID`, but only while
   `tenant_members` still lists the key's user (cached for at most 60 s).
   Once a member is removed, their key falls back to personal: no team reads
   and no team claims, without having to revoke the key.
3. **What is shared: the owner decides.** Each team has a sharing policy
   (`team_sharing`, one row per team), set by owners and admins in the
   dashboard:
   - **Projects** (the default): only the repos the owner lists
     (ADR 0044 `project_id`), or "every repo".
   - **Topics:** memories tagged with a topic the owner lists, such as
     `deploy` or `api-design`. Memories get an optional `topics TEXT[]`, set
     by the saving agent or by the person in the dashboard.
   - **All memory:** everything except `profile`.
   A memory is shared when it matches the policy at read time, so changing
   the policy takes effect at once, with no re-tagging. In every mode these
   are never shared:
   - `profile` memories (a person's own preferences);
   - anything saved before the person joined, unless they opt in for a
     repo or topic with `memro team share`.
   Writes record `memories.team_id = Agent.TeamID` for the member's team
   saves. Rules already travel with the repo through `.memro/rules.md`
   (ADR 0037).
4. **Reads.** Each memory query's filter becomes
   `agent_id = $me OR (team_id = $team AND <the team's policy matches>)`,
   plus the existing global layer for `$me`. In Projects mode, a teammate's
   memory is returned only for the same repo, and only if the owner listed
   that repo. The search cache keys on the team as well as the project.
   Every returned memory carries `author` (the member's email), so agents and
   the dashboard can say "Asha decided …".
5. **Changes to shared memories.** The author, or the team's owners and
   admins, can update or delete a team memory. Save-time linking and
   `Evolve` (ADR 0044 §6) may compare and supersede within one team and
   project, so a teammate's newer decision supersedes an older one. The older
   memory stays reachable through as-of reads (ADR 0034).
6. **Coordination.** When `Agent.TeamID` is set, the scope is
   `team:<tenant id>`: claims, the agents board, `memro send` inboxes,
   conflict notices and presence sync (ADR 0038) are shared by every member's
   agents. Across machines the rules stay advisory, as before. Two people on
   one machine (a shared box) is the one case where claims are strict.
   Coordination has three levels:
   - **Awareness:** the board shows who (person and agent) is editing what.
   - **Prediction:** overlapping changed lines, including another machine's,
     raise a conflict notice to both agents (ADR 0038, 0040).
   - **Prevention:** a risky step (landing over a teammate's held files, a
     git write in a checkout another agent owns) needs the agent to name the
     overlap and the person to approve, through the same "waiting for you"
     flow as `memro run` approvals. Plain edits are never blocked across
     machines; dangerous ones are never silent.
   Line ranges alone miss some integration problems: a rename on one side, a
   stale snapshot, or two changes that merge cleanly but break each other
   (the settings benchmark, #185). Notices say they are predictions, and
   `memro land` runs the tests on the combined result before it lands.
7. **Leaving.** A removed member's shared memories stay with the team, still
   attributed to them; that knowledge belongs to the team. Their personal
   memories were never shared and stay theirs. Deleting the organisation
   deletes its team memories.
8. **Permissions (RBAC).** One permission table, checked in one place (the
   auth middleware turns the member's role into a permission set; handlers ask
   for a permission, never a role):

   | Permission | Owner | Admin | Member | Viewer | Billing |
   |---|---|---|---|---|---|
   | `memory.read` (recall shared memory) | ✓ | ✓ | ✓ | ✓ | |
   | `memory.write` (save to shared memory) | ✓ | ✓ | ✓ | | |
   | `memory.edit_own` | ✓ | ✓ | ✓ | | |
   | `memory.edit_any` | ✓ | ✓ | | | |
   | `coord.claim` (claims, `memro send`, land) | ✓ | ✓ | ✓ | | |
   | `coord.view` (agents board) | ✓ | ✓ | ✓ | ✓ | |
   | `policy.manage` (what is shared) | ✓ | ✓ | | | |
   | `members.manage` (invite, remove, roles) | ✓ | ✓ | | | |
   | `billing.view` | ✓ | ✓ | | | ✓ |

   `member` is a new role; the existing four keep their meaning. Per-project
   roles (a contractor on one repo) can come later as an override row.
9. **People and agents are separate identities.** A person is a
   `tenant_members` row; each of their agents (Claude Code, Codex, …) is a
   key-backed agent identity linked to that person (`agent_identities.user_id`, migration 0007). An
   agent never has permissions of its own: every request resolves agent →
   person → role, so audit logs name both ("Asha's Codex"), and removing a
   person, or lowering their role, changes what all their agents can do
   within the 60 s membership cache, without revoking keys one by one.
10. **Limits.** Seats use the existing `max_members`. Team memories count
   toward the author's own memory limit, not a separate team pool, until
   pricing says otherwise.

**Tests first.** Isolation tests that fail on `main`:
- in each mode (projects, topics, all), what the policy covers is found and nothing else;
- changing the policy changes what is found at once;
- another repo's memory is not;
- a profile or global memory is not;
- a non-member and a removed member see nothing;
- end-user tenant keys (ADR 0025) are unaffected;
- claims conflict across two members' agents;
- each permission in the table is refused to the roles without it;
- removing a person stops all of their agents within the cache window;
- **10 members on separate machines, mixed agents:** one shared project and
  one private one; everyone finds the shared project's memories, nobody
  finds another member's private ones, the board shows all 10 people's
  agents, overlapping edits on two machines raise a notice on both, and a
  removed member's agents lose access. Run with fake agents in CI, then once
  with real Claude Code, Codex, Cursor and OpenCode across machines.

## Rollout

1. Server: this ADR, a migration adding `api_keys.team_id`, `memories.team_id`
   and an index on `(team_id, project_id)`, the read filter, attribution, the
   coordination scope, and the tests above.
2. Dashboard (memro-cloud): "Create key for <team>", and a team memory view
   showing authors.
3. CLI: team choice in `connect`, `memro team share`, and an author shown in
   recall output.
4. Docs: `authentication.md`, `api-reference.md`, the operations runbook.

## Alternatives considered

- **A shared team key.** Quickest to build, but it records no authors, and
  revoking one person means rotating everyone's key.
- **One fixed rule for every team.** Teams differ: some share one repo, some share everything. The owner picks instead; the default (listed repos) keeps side projects from leaking to
  teammates.
- **Share only memories marked `shared`.** Safest, but agents rarely mark
  memories, so little would actually be shared.
- **One agent identity per team.** Mixes everyone's personal memories
  together and loses per-person privacy.

## Consequences

- Teammates' agents recall each other's repo decisions, and claims and the
  agents board span the whole team.
- Every memory query gains a team branch: the isolation tests and the
  `(team_id, project_id)` index are required, not optional.
- Personal accounts, end-user tenants and existing keys behave exactly as
  before.
