# 0044. Project-scoped memory with a global layer
Date: 2026-12-12 · Status: Proposed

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
2. **Project identity.** The CLI's `repoIdentity` (from the git remote, the
   same in every clone and worktree). A repo without a remote gets a random id
   stored in `.memro/project` on first use, committed with the repo's rules
   (ADR 0037) so every clone shares it. The working directory alone is never
   the identity.
3. **Passing the project.** The hooks already see every `mcp__memro__*` call
   and rewrite the coordination ones to add the session (`hook.js`, PreToolUse,
   `updatedInput`); they add `project_id` to the memory calls the same way.
   The MCP server forwards it to the API; the SDKs take an optional
   `project_id`. No new detection system.
4. **Reads.** `/search`, temporal search, graph expansion, session contexts,
   `get_recent_memories` and export filter to
   `project_id = $1 OR project_id IS NULL` when a project is given, and to all
   memories when none is (today's behavior).
5. **Writes.** A memory saved with a project gets that project, except
   `profile` memories (the user's preferences), which stay global. An agent
   can save to global explicitly (`scope: "global"`).
6. **Comparisons.** Superseding and contradiction checks, `update_memory`,
   deduplication and graph relations only compare memories in the same
   project, or a project memory with a global one; never two projects.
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

- Tools with hooks (Claude Code, Codex, Gemini CLI, Cursor, OpenCode) get
  project memory. Tools without them (Claude Desktop, Windsurf) send no
  project and keep seeing everything, as today.
- Requests without a project behave exactly as before, so old CLIs, SDK users
  and self-hosters are unaffected until they opt in.
- Until the backfill runs, existing memories are global and still leak; the
  backfill, not the filter, is what removes today's pollution.
- A wrong project assignment hides a memory from where it's needed, so
  uncertain memories stay global and the dashboard shows what was assigned.
- The hook's file-name filter (#170) stays: it is about relevance to a file,
  not about projects.

## Build order

1. Isolation tests that fail on main (search, superseding, graph).
2. Nullable `project_id` column and index; migration.
3. Project identity in the CLI, including `.memro/project`.
4. Hooks add `project_id` to `mcp__memro__*` calls; MCP and SDKs forward it.
5. Filter every read path.
6. Project on writes; `profile` stays global.
7. Scope superseding, contradiction checks, dedup and graph relations.
8. Backfill job and the dashboard's list of unassigned project-named memories.
