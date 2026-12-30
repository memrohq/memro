# 0019. Server-Side Multi-Agent Coordination
Date: 2026-10-22 · Status: Accepted

## Context
Previously, Memro coordinated tasks across tools by saving procedural memories (`[CLAIMED] ...`, `[RELEASED] ...`, `[INTENT] ...`, `[HANDOFF] ...`) in the calling agent's private memory, with the client MCP server scanning the calling agent's last 100 procedural memories in the current session.

This approach had severe architectural shortcomings:
1. **No multi-agent visibility**: Multiple agents (and teammates) on the same user account or in the same tenant space could not see each other's claims. Claims were isolated to tools sharing a single agent identity.
2. **Race conditions**: Check-then-claim was performed on the client without database-level atomicity, allowing two agents to claim the same resource concurrently.
3. **No expiry**: If an agent process crashed or stalled, its claim remained indefinitely until manually released.
4. **Window limits**: Claims beyond the 100 most recent procedural memories became invisible.
5. **Memory pollution**: Coordination chatter polluted semantic, keyword, and temporal memory search and recall.

## Decision

### 1. Scope Rule: Who Sees Whose Claims
We reuse the identity and account model (ADR 0012, `store` package). Each coordination lease and intent is keyed by a canonical string `scope_key`:
- **Tenant / Space**: If the agent belongs to a dedicated tenant (`agent.TenantID != uuid.Nil`), the scope is `tenant:<tenant_id>`. All agents in that tenant or space share leases.
- **Owning User**: Otherwise, if the agent has an owning user (`agent.UserID != nil && *agent.UserID != uuid.Nil`), the scope is `user:<user_id>`. All agents owned by that human user (e.g. self-signup accounts with multiple agents) share leases.
- **Unclaimed / Standalone Agent**: Otherwise (self-signed-up unclaimed agents without an owner), the scope is `agent:<agent_id>`. The agent coordinates only with itself.

Claims and intents never leak across scopes. Isolation is strictly enforced in SQL queries by prefixing every predicate with `WHERE scope_key = $1`.

### 2. Dedicated Storage & Indexing
We add dedicated relational tables via migration `0030_coordination_leases.sql`:
- **`coordination_leases`**:
  - Columns: `id`, `scope_key`, `resource` (trimmed; values that look like file paths, containing `/` but not `://`, are cleaned with `path.Clean`, so URLs and plain names are kept as given), `holder_agent_id`, `holder_session`, `intent`, `created_at`, `heartbeat_at`, `expires_at`, `released_at`, `release_status` (`completed` | `abandoned` | `expired` | `handoff`), `handoff_summary`, `handoff_to`.
  - Partial Unique Index:
    ```sql
    CREATE UNIQUE INDEX idx_coordination_leases_active
    ON coordination_leases (scope_key, resource)
    WHERE released_at IS NULL;
    ```
    *Note*: Because Postgres partial unique index predicates cannot use non-immutable functions like `now()`, the partial index enforces uniqueness on `released_at IS NULL`. In the claiming transaction, any expired leases (`released_at IS NULL AND expires_at <= NOW()`) are reaped and marked with `released_at = NOW(), release_status = 'expired'`, safely clearing the partial index constraint.
- **`coordination_intents`**:
  - Columns: `id`, `scope_key`, `resource`, `agent_id`, `intent`, `created_at`, `expires_at`.
  - Non-blocking advisory declarations to detect potential overlaps without locking.

### 3. Lease Semantics
- **Atomic Claim (`POST /coordination/claim`)**:
  In a single transaction:
  1. Reaps expired leases on `(scope_key, resource)`.
  2. Queries active lease with `FOR UPDATE`. If held by the same agent, it idempotently extends the lease TTL and updates the intent.
  3. If held by another holder, returns `granted: false` with holder, holder session, intent, and expiry details.
  4. If no active lease exists, inspects the newest previous handoff on this resource to populate `handoff_summary`.
  5. Inserts the new lease using `INSERT ... ON CONFLICT (scope_key, resource) WHERE released_at IS NULL DO NOTHING RETURNING expires_at`. If a concurrent transaction won the insertion race, it gracefully falls back to returning `granted: false` with the winner's details.
  - Returns: `{ "granted": true, "lease_id": "...", "expires_at": "...", "handoff_summary": "..." }` or `{ "granted": false, "holder": "...", "intent": "...", "expires_at": "..." }`.
  - Default TTL: 15 minutes. Clamped between 1 second and 2 hours (configurable).
- **Heartbeat (`POST /coordination/heartbeat`)**:
  Holder only (or account admin). Extends `expires_at = NOW() + ttl`.
- **Release (`POST /coordination/release`)**:
  Holder only (or account admin). Sets `released_at = NOW()` and `release_status` (`completed` | `abandoned`).
- **Handoff (`POST /coordination/handoff`)**:
  Holder only. Sets `released_at = NOW(), release_status = 'handoff'`, saving `handoff_summary` and optional `handoff_to` (`next_agent_id`). When the next claimer claims the resource, `handoff_summary` is returned in their claim response. With no active lease (work that only had an intent), the handoff note is still recorded, as an already-released lease row; it fails with `409` only when another holder has the resource.
- **Check (`POST /coordination/check`)**:
  Non-blocking check returning:
  - `allow`: Unclaimed, expired, or currently held by the calling agent.
  - `warn`: Active intents on this resource declared by other agents in the same scope.
  - `block`: Active lease held by another agent in the same scope.
- **Active (`GET /coordination/active`)**:
  Returns all active leases and non-expired intents in the scope, optionally filtered by resource prefix.

### 4. Legacy Data Exclusion
Existing `[CLAIMED]` procedural memories in the database remain intact, but all search queries (`semanticIDs`, `keywordHits`, `TemporalSearch`) exclude memories where `metadata->>'action' IN ('claim', 'release', 'intent', 'handoff')`. This completely prevents coordination logs from polluting memory recall and synthesis.

### 5. Client Implementations
- **MCP Server (`memro_mcp`)**: Deleted the in-memory `CoordinationEngine`. Tool handlers (`claim_task`, `release_task`, `handoff_task`, `pre_action_check`, `log_intent`, `get_active_work`, `get_active_context`) now route directly to the new API endpoints via the Agent SDK, and a new `heartbeat_task` tool was added. Tool descriptions updated to explicitly state that claims are shared across agents in the same account/space and expire after the TTL.
- **SDKs (Go, Python, TypeScript)**: Added `Claim`, `Heartbeat`, `Release`, `Handoff`, `Check`, `Active`, and `LogIntent` methods. Python SDK provides a `with agent.claim("resource", intent=...):` context manager with automatic background heartbeating and release on exit.

### 6. Amendment (2026-10-23): telling tools apart, and folders
Found in production on the first two-tool test (Claude Code and Antigravity on one account):
- **Every tool was the same holder.** The hosted MCP runs a stateless Streamable HTTP transport, so it never issues an `Mcp-Session-Id`. Every tool connected with one API key landed in session `default` and could claim straight over another tool. The session is now resolved as: `?session_id=` on the MCP URL, then `Mcp-Session-Id`, then the client's User-Agent product (`ua:claude-code`; generic HTTP libraries are ignored), then `default`. `memro connect` writes `?session_id=<tool id>` into every tool's URL.
- **A folder claim didn't cover its files.** Leases matched the exact resource string, so a claim on `memro/bench` didn't block `memro/bench/run.py`. Claims and checks now treat path resources as a tree: a lease on a folder blocks claims and checks on paths inside it, and a lease on a path blocks claiming a folder that contains it. URLs and plain names still match exactly. Claims within one scope take a transaction-level advisory lock, so two overlapping claims can't both pass. A denied claim returns `holder_resource` when the conflicting lease is on a different path.
- **Messages name the tool.** Tools on one account share an agent ID, so MCP block messages name the holder's session (the tool) instead.

### 7. Amendment (2026-11-16): claims made by hooks, not by the model
Agents often skipped `pre_action_check` and `claim_task`, so a lease existed only when the model remembered it. And every Claude Code window shared the holder `claude-code` (the MCP URL's `?session_id=`), so two windows could edit one file. `memro connect` now installs a Claude Code hook (`cli/src/hook.js`, copied to `~/.memro/hooks/`) that:
- claims the file before every Edit, Write, MultiEdit and NotebookEdit, as holder `claude-code:<first 8 characters of the Claude Code session id>`, and denies the edit when another holder has it. Re-claiming extends the lease, so editing is the heartbeat.
- names the file `<origin repo name>/<path in repo>`, so every clone and worktree of a repo claims the same resource, matching the `memro/cli` style agents already use.
- releases the window's leases on `SessionEnd`.
- lets the edit through on any error (no key, offline, timeout of 3 s): Memro being down must not stop work.

The hooks also give agents status and messages, without new tables:
- **Status** is a lease on `agents/<session>` (TTL 2 hours, released on `SessionEnd`) whose intent is `<state> · <folder>`: `working` on `UserPromptSubmit`, `waiting for you` on `Notification`, `idle` on `Stop`. Re-claiming updates the intent. `memro agents` lists the status leases and the file leases by session.
- **Messages** are intents on `inbox/<session>` (TTL 2 hours), sent with `memro send`. The hook reads the inbox on `UserPromptSubmit` (added as context) and on `Stop` (returned as a block, which wakes the agent to act on it), remembering seen ids in `~/.memro/hooks/`. A stop that a message already restarted (`stop_hook_active`) doesn't read again, so agents can't wake each other in a loop. Messages are labelled as coming from other agents, not the user. An agent sitting idle at its prompt runs no hooks; outside herdr it reads the message when it next gets a prompt.

Refinements from a live test with three Claude Code agents in [herdr](https://herdr.dev) panes:
- **Files are held for one turn.** A `Stop` with no new messages releases the window's file leases (the status lease stays). The agent never knew it held them, so it couldn't honour "please release"; now an idle agent blocks nobody, and a refused agent is told the file frees up when the holder's turn ends.
- **Wait in line.** A file held in the same checkout is re-claimed every 3 s for up to 60 s (`MEMRO_HOOK_WAIT_SECONDS`) before the edit is refused, so an agent running on its own finishes its task instead of giving up. The PreToolUse hook timeout is 90 s.
- **Worktrees warn instead of deny.** The lease intent ends with `[<checkout folder>@<host>]`. When the holder is in a different checkout, the edit goes ahead with `additionalContext` warning of a merge conflict; separate branches only meet at merge time. The warned agent logs an intent on the file and sends the other session an inbox notice, deduplicated per unordered session pair and file for one hour. The server records `conflict-pair-notified`, so the board shows both agents on the event while a lease still has one holder (2026-12-07; ADR 0040).
- **herdr wake.** Inside herdr (`HERDR_ENV=1`) the status intent ends with `[herdr <session> <pane>@<host>]`. `memro send` to an idle agent on the same machine runs `herdr agent prompt <pane>` with a short nudge, which fires the agent's `UserPromptSubmit` hook and shows it the message. Across machines it waits for the next prompt.
- The location tags live in free-text intents until leases get a metadata field.

**Codex** uses the same script (`~/.memro/hooks/memro-hook.mjs codex`) from `~/.codex/hooks.json`, since Codex hooks take the same input and output as Claude Code's. Differences: every file edit is `apply_patch`, so the hook claims each path in the patch's `*** Add/Update/Delete File:` and `*** Move to:` lines; there is no Notification event; SessionEnd may run for at most 3 seconds; and Codex skips a new or changed hook until the user trusts it in `/hooks`. Holders are `codex:<session>`.

**Shell and git** (2026-11-16): the hook also runs on `Bash` (both tools). Files a command writes or deletes (redirects, `tee`, `sed -i`, `rm`; a heuristic, not a shell parser) are claimed like edits; other commands make no call. Git commands that throw away uncommitted work (`stash` except `list`/`show`, `reset --hard`, `clean -f`, `checkout` of a branch, `--`, `.` or `-f`, `restore`, `switch`) are refused while another session has a file lease or its status in the same checkout: an idle agent no longer holds files, but its uncommitted edits are still on disk, so status leases now carry the checkout tag too (`<state> · <folder> [<checkout>] [herdr …]`). Waits, refusals and warnings are appended to `~/.memro/hooks/log.jsonl`.

A lease held by the shared MCP session `claude-code` doesn't block the hook, because it may be the same window.

**Tasks and briefings** (2026-11-16): conflicts used to surface at the first edit. Now `UserPromptSubmit` records the prompt's first line (up to 80 characters) as the task in the status lease (`<state> · <repo> — <task> [<checkout>]`, kept for later states in `~/.memro/hooks/task-<session>.txt`), and returns a briefing as `additionalContext` when other sessions work in the same repo: their status and the files they hold, with a ⚠ for each held file the prompt names. The briefing and the inbox share one `/coordination/active` call. In a live test, an agent given a task touching a held file did the free file first. Refusals and briefings explain that lease names are `<repo>/<path>`, after an agent took one for a different file than its own.

**Handoff notes** (2026-11-16): a `Stop` with no new messages now hands each file lease off (`/coordination/handoff`) instead of releasing it, with the note `<session> (task: <task>): <start of the last assistant message>`, from Stop's `last_assistant_message` or the end of the Claude Code transcript. The server already returns the newest handoff summary to the next claimer; the hook shows it once per window as `additionalContext` and skips the window's own notes (the note starts with the session, since `handoff_from` is the shared agent id). In a live test, a second agent editing the same file was shown what the first changed and why.

**More tools** (2026-11-17): Gemini CLI, Cursor and OpenCode run the same script through per-tool adapters (`ADAPTERS` in `hook.js`) that turn their hook input into Claude Code's shape and the reply back:

| Tool | Hooks | Refuse edits/shell | Briefing, messages | Notes on edits | Wake on message |
|---|---|---|---|---|---|
| Gemini CLI | `settings.json`: BeforeTool (`write_file`, `replace`, `run_shell_command`), BeforeAgent, AfterAgent, Notification, SessionEnd | `decision: deny` | BeforeAgent `additionalContext` | no (BeforeTool can't add context) | AfterAgent `deny` → new prompt |
| Cursor | `hooks.json` (flat, `version: 1`): preToolUse (Write, Delete), beforeShellExecution, beforeSubmitPrompt, stop, sessionEnd | `permission: deny` | no | no | stop `followup_message` |
| OpenCode | plugin file: `tool.execute.before` (edit, write, patch, bash), `chat.message`, `session.idle`, `session.deleted` | throw | no | no | no |

OpenCode loads every export of a plugin file as a plugin, so the plugin exports only `MemroPlugin`. Copilot CLI's hooks fit too, but memro-cli doesn't connect Copilot CLI yet; that comes with a client entry for it. MCP holder rewriting stays Claude Code and Codex only.

**Short holds and retries** (2026-11-17): the launch benchmark (journal 2026-11-17) found Memro runs 2.2× slower than an uncoordinated folder, from agents waiting on files held for a whole turn, and its only losses were agents that stopped and asked the user after a refusal. Each edit's claim now has a 45 s TTL (`MEMRO_HOOK_HOLD_SECONDS`), renewed by the next edit; the files a turn touched are kept in `~/.memro/hooks/touched-<session>.json` so its handoff note still covers files whose holds ran out (the server records a handoff without an active lease). Uncommitted work stays protected from destructive git by the agent's status lease, which lives for the turn. Refusals and briefings tell the agent to do the rest of its task and retry, and to message the holder or ask the user only after several tries.

**Per-window MCP holder** (2026-11-16): the hosted MCP server is stateless and every window of a tool connects with the same URL, so MCP claims could only name the tool. The coordination tools (`claim_task`, `heartbeat_task`, `release_task`, `handoff_task`, `log_intent`, `pre_action_check`) now take an optional `holder_session`, and the hook's PreToolUse on `mcp__memro__*` fills it with the window's session through `updatedInput` (with `permissionDecision: "allow"`, which the rewrite requires; these tools only touch the user's own leases). A window's MCP and hook claims are then one holder, so overlapping claims by the same window pass, and two windows block each other. Clients without the hooks keep the connection's session.

### 8. Amendment (2026-11-18): landing worktree branches one at a time
Worktrees (the model of Orca, T3 Code, Paradev, and our own rules) keep agents apart while they work and move every collision to merge time: in the launch benchmark 4 of 5 branches conflicted every run, and Memro's warnings didn't change that (20/100 tasks landed either way). Warning is not enough; the merges themselves need an order.

`memro land`, run in a worktree, lands its branch on the branch the main checkout has out:
- It claims `land/<repo>` (named after the main checkout's repo, so every worktree of a repo shares it), waiting up to 100 s (`MEMRO_LAND_WAIT_SECONDS`, below agents' 2-minute shell limit) and otherwise exiting 2 with who is landing. The branch is untouched until the claim is granted.
- It rebases the branch on the target. On a conflict it stops (exit 1), keeps the lease (10 minutes, renewed by running `land` again), and lists the conflicted files with the commits that landed on them since the branch started, so the agent resolves knowing what the other change was for.
- On a clean rebase it fast-forwards the target in the main checkout and hands the lease off with `<session> landed <branch>: <last commit subject>`, which the next lander sees.
- It refuses to run with uncommitted changes, from the main checkout, or with a rebase still in progress.

No server change: it is an ordinary lease. Still planned: claiming the files a plan will touch before work starts, so overlapping tasks are ordered before any code is written.

**Planned: a team board** (decided 2026-11-18, to build after the launch benchmark). "Multiplayer" agent sessions (anyone can watch, redirect or take over a running agent) are being built by the coding tools themselves, each inside its own tool. What none of them will build is the view across tools. The dashboard gets a read-only board of every agent on the account, whatever tool runs it:
- each session's status and task (`agents/<session>` leases), the files it holds, landings (`land/<repo>` handoffs), and the handoff notes on files;
- a "send message" action that posts to `inbox/<session>`, as `memro send` does.

It reads only what coordination already stores, so it needs no server change, and it shows no transcripts: Memro keeps facts, not raw sessions, and live session streaming would change that promise. Watching an agent's steps live is left out until users ask for it once the board ships. We ask in the GitHub discussion first whether people would use the board.

Measured by two new arms in `bench/coordination/run.py`: `worktrees-land` (agents rebase and fast-forward with plain git, the fair baseline) and `memro-worktrees-land` (the same steps through `memro land`); the instructions ask for the same steps in both. Plan and pass bars: `docs/benchmarks/coordination-v3-plan.md`.

### 9. Amendment (2026-11-29): many agents on one account
Goal: an account running 1000 agents at once stays coordinated. Three things stopped that:
- **Rate limits were per key.** Every agent on a key shared 200 calls a minute per endpoint, and agents on one machine shared one address's 200. Now `/coordination/*` is limited per session (body `session_id`, else `X-Session-Id`, else the credential), and the key as a whole is capped at 100 sessions' worth. A valid key gives back its address hit for every request, not only tenant end users.
- **The hook let edits through on a 429.** It failed open on every error, so a throttled agent edited without a lease. A 429 now refuses the edit and tells the agent to retry; every other failure still lets it through. The hook sends `X-Session-Id` on every call.
- **Every claim in an account waited for one lock.** Claims now lock each containing folder shared and their own path exclusive (`pg_advisory_xact_lock_shared` / `pg_advisory_xact_lock` on `hashtextextended`), so only overlapping claims wait. A claim takes its exclusive lock last, so it never waits while holding one. The overlap check is now index lookups (exact path, containing folders, and a byte-ordered range for paths inside), using migration 0040, instead of reading every active lease.

Measured locally (one laptop, one Postgres): 1000 sessions on one key, 5 claims each, at once: 5000/5000 granted, no 429s; 71s with the account lock, 36s with path locks, 26s with the indexes, against 14.5s for 5000 plain authenticated requests. `TestCoordination_ConcurrentFolderAndFileClaims` fails without the locks.
### 10. Amendment (2026-11-29): desktop and phone apps
People running many agents need to see them without a terminal, and to hear when one needs them.
- The apps live in the private repo `memrohq/memro-app`.
- **Desktop** (Go + Wails v3 like Sayki): a menu-bar board that polls `/coordination/active` with the key `memro-cli connect` saved, shows each session's status and held files, notifies when an agent newly waits, and sends messages as `inbox/<session>` intents (what `memro send` does).
- **iOS** (Flutter): the same board after email-code sign-in (a session token in the Keychain). Android comes later.
- **Push**: phones register their FCM token with `POST /devices` (`DELETE /devices` on sign-out), stored per coordination scope in `push_devices` (migration 0041). When a claim on `agents/<session>` is granted with a status starting "waiting for you", the server sends an FCM push to the scope's phones, at most once per 10 minutes per session per server process, and forgets tokens FCM reports as unregistered. Off unless `FCM_SERVICE_ACCOUNT_JSON` is set, or, on a Google Cloud VM, `FCM_PROJECT_ID` (the VM's own service account sends, with no key file; it needs `roles/firebasecloudmessaging.admin` in that project). Approval waits ("Approve: …") carry the iOS category `MEMRO_APPROVAL` for Approve/Deny buttons.
- No new coordination data: the apps read what the hooks already write.

### 11. Amendment (2026-11-29): live, across machines
The apps polled every 5 seconds and read conflicts from one Mac's hook log. Now:
- **Events**: the hooks also send each refusal, wait, worktree warning, blocked git wipe and rule warning to `POST /coordination/events` (stored in `coordination_events`, migration 0042, purged with the other coordination rows). `GET /coordination/events` lists them, so conflicts from every machine show in the apps. A hook waits for its reports before exiting; a failed report is dropped, never fatal. ADR 0040 adds `push-overlap-warned` and `wip-commit-refused` to this same event stream.
- **Stream**: `GET /coordination/stream` is Server-Sent Events. It sends `change` whenever a scope's board or events change (claims granted, releases, handoffs, intents, events); clients then refetch. Changes travel through Postgres `NOTIFY` on `memro_coordination`, so a change made through any server instance reaches streams on every instance. Each instance holds one dedicated `LISTEN` connection outside the pool (a pooled one held forever blocks closing the pool). The stream lifts the server's write timeout for itself and sends a comment every 25 s so proxies keep it open.
- **Push dedupe** moved to the database (`push_waits`), so a phone buzzes once per wait however many instances run.
- **Address limit for bursts**: §9's "a valid key gives back its address hit" still counted each request on arrival, so 1,000 agents on one machine got 3,604 429s on staging before any request was checked. A request carrying credentials is now counted against its address only if its credentials fail (protected routes) or on routes that don't authenticate it (public and extension routes), so a credential header never skips the limit.

### 12. Amendment (2026-11-29): claim throughput
Profiling a local load test (1,000 sessions, 6,000 claims; `PPROF_ADDR` and `pg_stat_statements`) showed the Go server used about a third of a core; claims waited on Postgres. Changes:
- A claim sends its folder locks and all four reads as one pipelined batch (pgx `SendBatch`): 4 round trips instead of about 10. The overlap read is two index lookups (folders above, paths below); the resource itself is the existing-lease read.
- The last handoff note for a file was found by scanning every lease the account ever held (14 ms at 26k rows); migration 0043 indexes handoffs by file.
- Who a credential belongs to (API key, session, signing key) is cached for 30 s, saving 2–3 queries per request. A write to `/identity`, `/api-keys`, `/tenant/`, `/admin/` or `/auth/logout` clears the cache on that instance; other instances may accept a revoked credential for up to 30 s.

Same machine, before and after: 490 → 620–720 claims/s, p99 3.9 s → 2.2–2.4 s, every claim answered. The remaining time is Postgres CPU inside Docker on a Mac, so the next measurement needs a Linux host.

## Consequences
- Multi-agent teams sharing a tenant space or user account work safely without collision or race conditions.
- Abandoned leases from crashed agents or sessions automatically expire after the TTL without blocking resources.
- Search and recall quality is preserved without coordination memory noise.
- Prometheus counters `memro_coordination_claims_total`, `memro_coordination_expirations_total`, and `memro_coordination_handoffs_total` provide real-time observability into multi-agent coordination.

## Holders are agent + session (amendment)
The tools on one account (Claude Code, Cursor, Codex connected with `memro-cli connect`) share one agent and one API key. If a lease belonged to the agent alone, one tool's claim would not block the others, the very case coordination exists for. So a lease belongs to **agent + session**:
- The session is the request's `session_id`, else the `X-Session-Id` header, else the credential (`key:<API key id>`, `sig:<signing key>`), else `dashboard` for dashboard sessions.
- The hosted MCP server sends each client connection's `Mcp-Session-Id` (as `mcp:<id>`), unless the connection URL sets `?session_id=`.
- Re-claim, `check` → `allow`, and heartbeat/release/handoff **by resource** match agent and session. By `lease_id` (an unguessable ID only the holder received) the agent must match, so a restarted process can still release its lease.
- Intents carry their session too; `check` warns about intents from every other agent or session.

## Retention
Released leases and expired intents are purged after 30 days by an hourly job (`RunCoordinationPurge`). Active leases are never purged.
