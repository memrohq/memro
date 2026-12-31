# 0044. Project-scoped memory with a global layer
Date: 2026-12-12 · Status: Accepted

## Context

All of an account's memories are one pool. Every API key the account makes
belongs to the same agent identity, and a memory records no project or repo,
so an agent working in one repo recalls decisions from every other. Measured
on a real account on 2026-12-12: searches about Memro returned memories from
RunTheory, Vaultnel and LookStay, and the first-edit file lookup showed the
same Memro release note for `README.md`, `plan.js` and `package-lock.json`.

Three earlier attempts at scoping didn't work:

- `memro-cli connect` offered "Separate for this project" with a dashboard API
  key. The key reads the same memory, so it isolated nothing (removed in #170).
- The hook sent `repo_id` to `/search`, which never read it (removed in #170;
  file memories are now filtered by naming the file instead).
- Contradiction resolution (ADR 0021) compares memories across the whole
  account, so a new decision in one project can mark another project's
  decision as superseded.

The hosted MCP server can't tell the project either: tools' MCP config is
global, so a `recall` reaches mcp.memro.co without a folder or repo.

## Decision

Memories get an optional project. Retrieval returns the current project's
memories plus global ones, and never another project's.

1. **Schema.** `memories.project_id TEXT NULL`, indexed with `agent_id`. NULL
   means global. No new table: a project is its stable id, not a registered
   object, until something needs more.
2. **Project identity.** The CLI's `repoIdentity`: the SHA-256 of the git
   remote's host and path, the same in every clone and worktree and the same
   `repo_id` coordination already sends, so the repo's path never leaves the
   machine as a project id. A repo without a remote gets a random id stored in
   `.memro/project` on first use, committed with the repo's rules (ADR 0037)
   so every clone shares it. Outside a repo there is no project: memory stays
   global. The working directory alone is never the identity.

   *Amended 2026-12-21.* The first match wins:
   1. A committed `.memro/project` at the repo's top. A renamed repo, a fork,
      or a repo that gains a remote later keeps its memory.
   2. The remote's identity.
   3. A new id written to `.memro/project`. In a repository without a
      remote, linked worktrees reuse the primary checkout's marker when
      available. Before any marker exists they agree on one id through
      local state keyed by the common Git directory. Existing checkout
      markers stay authoritative, so previously separate histories remain
      reachable.
   4. Outside a repo, a `.memro/project` in the folder or a parent below the
      home folder, so a plain folder can opt in.
   5. Outside a repo, the one repo this session's recent edits are in (an agent
      started in a folder of several repos). Edits in two repos stay global.

   `connect --project` writes `.memro/project`: the remote's id in a repo, so
   clones agree before it is committed, or a new id in a plain folder. Plain
   `connect` says which memory the folder uses. `memro doctor` reports a
   server whose `remember` has no `project_id`, which is what hosted MCP ran
   until the memro-cloud core pin caught up (2026-12-21).
3. **Passing the project.** The hooks already see every `mcp__memro__*` call
   and rewrite the coordination ones to add the session (`hook.js`, PreToolUse,
   `updatedInput`); they add `project_id` to the memory calls the same way.
   The MCP server forwards it to the API; the SDKs take an optional
   `project_id`. No new detection system.
4. **Reads.** `/search`, temporal search, graph expansion, session contexts
   and the memory list (`get_recent_memories`) filter to
   `project_id IS NULL OR project_id = $1` when a project is given, and to all
   memories when none is (today's behavior). The search cache keys on the
   project, so one project's cached results are never served to another.
   Export stays the whole account: it is the user's copy of their data.
5. **Writes.** A memory saved with a project gets that project, except
   `profile` memories (the user's preferences), which stay global. An agent
   can save to global explicitly (`scope: "global"`).
6. **Comparisons.** Save-time linking (the `updates` edges that mark a memory
   superseded) and `Evolve` (episode consolidation and its contradiction pass)
   only compare memories in the same project, or a project memory with a
   global one; never two projects. `Evolve` writes one consolidated memory per
   project. `update_memory` replaces one memory in place and keeps its project.
7. **Backfill.** A one-off job assigns a project only when the source says so
   (a GitHub connector memory names its repo) or exactly one known project is
   named in the text. Everything else stays global, and the dashboard lists
   global memories that name a project for the user to assign. Never guess.

Tests come first: cross-project isolation tests for search, superseding and
graph expansion that fail on main, then the changes that pass them.

## Alternatives considered

- **A separate account or agent per project.** Isolates fully, but loses the
  shared preferences and rules layer, and each project needs its own sign-in.
- **Organisation keys with `X-Memro-User` per project** (ADR 0025). Real
  isolation today, but it's built for an app's end users, needs an org admin,
  and still shares nothing across projects.
- **A filter on `/search` only.** Leaves superseding, graph and dedup leaking,
  the failure the RunTheory/BainUP case shows.
- **Agent scope and per-agent permissions.** Solves a team problem no user has
  yet; can sit on top of `project_id` later.

## Consequences

- Tools whose hooks can rewrite an MCP call's input get project memory: Claude
  Code, and Codex where its hooks honour `updatedInput` (as for the
  coordination calls). Tools without hooks (Claude Desktop, Windsurf), and
  hooked tools whose MCP tool names or hook output differ (Gemini CLI, Cursor,
  OpenCode), send no project and keep seeing everything, as today.
- Requests without a project behave exactly as before, so old CLIs, SDK users
  and self-hosters are unaffected until they opt in.
- Until the backfill runs, existing memories are global and still leak; the
  backfill, not the filter, is what removes today's pollution.
- A wrong project assignment hides a memory from where it's needed, so
  uncertain memories stay global and the dashboard shows what was assigned.
- The hook's file-name filter (#170) stays: it is about relevance to a file,
  not about projects.

## Build order

Steps 1–7 shipped together (migration 0053); step 8 is a follow-up.

1. Isolation tests that fail on main: search, temporal search, the memory
   list, session contexts, save-time linking and `Evolve`.
2. Nullable `project_id` column and index (migration 0053).
3. Project identity in the CLI, including `.memro/project`.
4. Hooks add `project_id` to `mcp__memro__*` memory calls and to the
   first-edit file lookup; MCP and the Python, JS and Go SDKs forward it.
5. Filter every read path, and key the search cache on the project.
6. Project on writes; `profile` stays global; `scope: "global"`.
7. Scope save-time linking and `Evolve`.
8. Backfill job (with a dry run to review first) and the dashboard's list of
   unassigned project-named memories.

   The backfill shipped as `POST /admin/memory-projects/backfill` (platform
   admins only). Without `?apply=true` it is a dry run: it reports how many
   memories each rule would assign, how many name two or more projects and stay
   global, how many `updates` links between projects it would drop, and up to 20
   samples, and it writes nothing. Run it once dry, review the samples, then
   apply. The dashboard list waits until the dashboard is worked on again.
