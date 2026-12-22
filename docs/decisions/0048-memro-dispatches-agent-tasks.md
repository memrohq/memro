# 0048. Memro dispatches agent tasks
Date: 2026-12-22 · Status: Proposed

## Context

Today a person ran the agent loop by hand: assigning tasks, ordering them,
answering agent questions and approvals, reviewing results, and landing work.
A second task could branch before the first landed; Codex approval requests
were invisible; landing remained manual; conflict warnings were noisy.

## Decision

Tasks are team/owner scoped records containing repo, title, brief, dependencies,
base, assignee, optional machine, review/reviewer, `test_command`, nullable
requirements, retry policy, current attempt, question, result, blocker, creator,
and UTC timestamps. `test_command: null` selects land detection: `.memro/land-test`,
then `package.json`, `go.mod`, or pytest; the resolved command is recorded in
verification. `assignee: any:<tool>` sets
`requires.tool`.

The lifecycle is queued -> ready -> claimed -> running -> waiting_for_input ->
running; running -> review_required -> changes_requested -> running;
review_required -> approved -> landing -> completed. Failed, cancelled,
blocked, and needs_attention are explicit states. Failed or cancelled
dependencies block dependents. Completing work, approval, and landing are
separate events. `review: none` approves automatically after verification.
Claim is the only way to take a ready task; it is atomic/idempotent and creates
an attempt with worker identity, heartbeat, and lease. Worker writes are
attempt-fenced. Expired leases become needs_attention and need human retry,
resume, or cancel at `POST /coordination/tasks/{id}/recover`, guarded by the
attempt ID shown to the human. Retry is bounded by `retry_policy.max_attempts`.

Recovery checks the stored lease under the task lock, including when the
first request after a restart is a recovery action. The heartbeat gap and
the accepted human decision commit together. Concurrent requests for the
same recovery produce one state change. On a 409, read the current task
before deciding what to do next. An expired lease cannot prove the old
process has stopped. Check the worker before authorizing replacement work.

Resume renews the same attempt and preserves its result. If that attempt
has an unanswered question, resume restores `waiting_for_input` until a
human answers. A late answer cannot revive an expired attempt. Retry fences
the old attempt and keeps its question in history, outside the replacement
attempt. Reaching the verification limit ends the worker lease. Only human
recovery can authorize further execution.

Task dependency cycles are rejected on create/update with 400
`{"error":"dependency_cycle","path":[...]}`. `GET
/coordination/tasks/graph?repo=` returns nodes, edges, and states. A landed
dependency makes children ready with its commit as base; a failed/cancelled
dependency blocks them. External `pr:<repo>#<n>` dependencies stay queued until
an integration reports landing.

Workers register at `/coordination/workers` with worker ID, machine, tools,
repos, free slots, heartbeat, and a 90-second lease. Requirements match tool,
repo coverage, and commit ability; a non-capable or full worker gets
`409 {"error":"not_capable"}`. The registry and task orchestration are
optional; coordination hooks continue to work without tasks. Registration
responses include `heartbeat_at` and `lease_expires_at`; re-registration is a
heartbeat. Unspecified requirement fields are null.

An agent report is never evidence. Before review the dispatcher outside the
sandbox checks commit existence, ancestry from base, a non-empty diff, and
reruns the land test command. The result's verification records commit, base,
`is_descendant`, diff files, test command/status/exit code/summary, verifier,
and UTC time. Only verification is shown for review. Failed verification sends
the task back to running with a structured, redacted `verification_failed`
note; verification failures are counted per task and the task becomes
needs_attention when they reach `retry_policy.max_attempts` (default 2).

When a reviewer is configured, only a human session authenticated as that
user UUID may decide the review. Without one, the task's created-by user or
a team owner/admin may review. Agent API keys never authorize review decisions.
`X-Session-Id` is a worker label and carries no human authority. The server
checks the current `attempt_id` under the task lock for reviews, answers and
recovery. An explicit empty ID is valid only for cancelling an unclaimed task.

Approval records the approver and pins the verified commit on the attempt in
the same transaction. This includes automatic approval for `review: none`.
The landing worker must present the claiming credential and session, even
after the execution lease ends. The server checks both commit fields against
the approval at token issuance, bundle download and landing completion.
The resulting main commit may differ, while verification retains the reviewed
commit.

Migration 0060 resolves legacy session IDs to user IDs. Opaque reviewer labels
remain assigned and cannot authorize review until explicitly mapped to the
intended user. A legacy human approval requires fresh review. In-flight landings
and attempts without a recoverable worker credential enter `needs_attention`.
Check the worker and main before retrying to avoid duplicate work.

One append-only event log records creation, assignment, claims, heartbeat
gaps, plans, conflict warnings, questions/answers, completion, review, landing,
verification, tests, and main updates. Events carry task/attempt IDs and human,
agent, or system actors. Answers, reviews, and recovery require a human session;
agents cannot approve their own tasks. Worker credentials are scoped to the
task's team/project. Hosted workers use a short-lived task/workspace scoped
`coordination:workspace-dispatch` token for claims, heartbeats, questions,
results, and verification, never human answers, reviews, or recovery.

For an approved hosted-workspace task, the landing worker requests an export:

```http
POST /coordination/tasks/tsk_01J/land
Content-Type: application/json

{"attempt_id":"att_7f3c"}
```

The response contains an `export_url` at
`/coordination/tasks/{id}/attempts/{attempt_id}/bundle`, a 10-minute,
single-task/attempt token, and its expiry:

```json
{"export_url":"/coordination/tasks/tsk_01J/attempts/att_7f3c/bundle","token":"<base64url token>","expires_at":"2026-12-22T04:22:03Z"}
```

The authenticated export is a `git bundle` of `base..commit`, available only
after approval and fenced by attempt ID. The token contains 32 random bytes
encoded with base64url; the server stores only
its SHA-256 hash and marks it used after authorization. This export token is
distinct from the Cloud-signed Ed25519 workspace-run token. A
non-approved task returns 403 and a stale attempt returns 409. The server owns
token/state checks and streams bytes through the `extension.TaskBundles`
interface; memro-cloud supplies the in-process bundle source with
`app.WithTaskBundles`. Self-hosted deployments without the extension return
501 `not_available`. The bundle GET uses `Authorization: Bearer <token>`.
Expired, reused, or invalid tokens return 403. After fetching, the landing
worker reports the outcome through `POST /coordination/tasks/{id}/transition`:

```json
{"to":"completed","attempt_id":"att_7f3c","main_commit":"fedcba98"}
```

Alternatively, a failed landing transitions to `failed` with
`{"kind":"land_failed","summary":"<redacted summary>"}` in `note`.

The machine value is a local memrod hostname or `workspace:<id>`. Local
dispatchers never claim hosted workspace tasks; memro-cloud's hosted runner
claims them. Orca/SSH host IDs are note-only. `memrod` performs machine-local
agent and checkout work. Existing coordination remains independent of tasks.

ADR 0039 leases/intents and ADR 0047 risk-based checks continue to coordinate
resource contention and `memro land` remains the final landing safety gate.
ADR 0046 defines the per-machine memrod runtime. ADR 0045 supplies team scope
and RBAC.

## Alternatives considered

- Keep the loop in a human board: this retains the manual ordering, approval,
  and landing failures that motivated this decision.
- Let agents choose task order: dependent work can branch from stale bases.
- Trust the agent's test report: the dispatcher must inspect the commit and
  rerun the repository's land tests.

## Consequences

- Memro sequences dependencies and exposes questions and approvals.
- Leases, fencing, recovery, capability checks, and append-only events make
  dispatch auditable and recoverable.
- Hosted workspace landing requires the cloud export path and a revocable,
  short-lived token implementation.
- External PR dependency completion remains a later integration.
