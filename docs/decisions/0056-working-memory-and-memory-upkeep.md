# 0056. Working memory per task, and keeping long-term memory current
Date: 2026-12-28 · Status: Proposed · Builds on 0019, 0044, 0047, 0055

## Context

Memro's memories are long-term: a fact, decision or rule is kept until someone
deletes or replaces it. What an agent is doing right now is spread over parts
built at different times:
- the agent's status: task, last step, changed files, last test result;
- handoff notes at the end of a turn, shown to the next agent that edits the
  same files, kept 30 days;
- the inbox of messages between agents;
- the recovery note after a context compaction (#493).

Feedback from a three-agent session (#492) named the gaps: context lost after
compaction, handoffs relayed by hand, and recall returning unrelated, older
memories. Part of the last one is agents saving things that go stale ("PR
open", "next: fix X") as long-term memories, or saving nothing.

Long-term upkeep has already moved to a queue of changed memories. `Evolve`
revisits the affected lessons and checks for updates. When
`MemoryUpdateDetection` is enabled, the server also starts `RunUpkeep` to
process that queue in the background. Manual runs remain available. The
proposal below describes how this work should interact with task records.

## Decision

### 1. Working memory: one record per task, captured by the hooks

A task's working memory is what a fresh session, or another agent, needs to
carry on: the goal, decisions made in this task, what was tried and failed, the
last test result, files changed and not committed, and open questions.

- **Captured, not written.** The hooks fill it from what they already see:
  prompts, steps, edits, tests, commits, PRs, handoffs and messages. Agents
  can add a line with a tool call, but nothing depends on them remembering to.
  In the rule-depth study (MR-2026-09), what agents had to fetch themselves
  reached them less often than what was shown to them.
- **One key per task.** Within the account and repository, use the task ID.
  If none exists, generate a unique ID when work starts and persist it in
  the session. Pass that ID through explicit handoffs and recovery. A branch
  helps find records but never identifies a task by itself. Concurrent tasks
  on one branch stay separate, and each new task gets a fresh ID.
- **Show the record** after compaction, on a task handoff or when a session
  resumes that task. A new session on the same branch needs an explicit task
  match before it receives the record. On recovery, keep the live task
  lookup for the current review decision and correction feedback. If the
  lookup fails, mark the review state unknown and retry before treating
  any corrections as complete.
- **Keep file handoffs available for 30 days.** On a file claim, look up the
  latest eligible handoff by coordination scope and file, even across tasks.
  Retain the addressed handoff summary independently of task expiry. Apply
  the existing recipient checks and never expose the other task's full record
  through a file claim.
- **Bounded.** A fixed number of short lines, oldest steps dropped first, and
  shown within a token budget (about 300 tokens), with secrets redacted as
  status text is today.
- **It expires.** A task record expires a few days after completion or
  after a longer idle period. A branch merge alone cannot end other tasks.
- **Decisions are promoted.** When the task finishes, lines marked as decisions
  or rules become long-term memories in the project (ADR 0044); the rest is
  dropped. The agent or person can still save anything else by hand.

Status and recovery become views of the task record. File handoffs keep
their own limited history.

### 2. Long-term upkeep

- **Compare eligible neighbours.** Follow ADR 0044. Compare memories in the
  same project and allow a project memory to update an eligible global
  memory. Never compare two different projects. Preserve ownership, tenant
  and visibility checks in both the save path and the background worker.
- **Compare two live facts.** A possible correction gets a
  reviewable `associated` edge. Both facts remain visible. Only a confirmed
  correction gets an `updates` edge that ranks the older fact down. Keep the
  older fact for historical questions. The current recall resolver can
  infer supersession from short conflicting text alone. Under this proposal
  text similarity alone never establishes supersession. Require affirmative
  confirmation, including while one or both records still await comparison.
  If comparison fails, keep both facts eligible. Test retrieval and ranking
  before the worker runs, after it flags a possible pair, after a failed
  comparison, and after confirmation. Only the last case should rank down
  the earlier fact on the basis of a correction.
- **Record decisions independently of graph edges.** Write a scoped,
  server-controlled decision record in the same transaction as the change.
  Include the event ID, owner and tenant, actor, decision, timestamp, prior
  memory ID and successor ID. Owner replacement archives the original, so
  reference its archive entry in this record without requiring a live
  foreign key to the old row. The decision survives archival and remains
  subject to the account's deletion policy. Test commit and rollback,
  including removal of the original's graph edges. Historical lookup must
  use authorized archive access for this path.
- **Review inferred links.** Between live memories, only an authorized
  approval for that pair confirms an update. Similarity checks can propose
  associations only. Treat legacy `updates` edges as pending without trusted
  approval evidence. Include those pending pairs in `AnalyzeConflicts`
  alongside proposed associations, deduplicated by pair. Suppress an open
  proposal only after a decision for that proposal, including rejection.
  Rejection keeps both facts eligible. Verify that a legacy pair can be
  reviewed exactly once and cannot be decided by another account.
- **Use one confirmation check.** Apply it before candidate exclusion, graph
  expansion, resolution, scoring and consolidation. In particular,
  `noActiveReplacementSQL` must keep both episode evidence and earlier
  lessons eligible for unconfirmed pairs. Compare an unconfirmed legacy edge
  with the same fixture without the edge. The resulting lessons and evidence
  must match. Repeat after approval to verify the replacement is respected.
  Invalidate affected caches when decisions change. Cover keyword, vector
  and hybrid recall, including cached reads.
- **Allow delayed linking.** A save can return once the memory and its pending
  work are durable. It need not wait for the comparison. The worker retries
  outstanding work within the existing batch limits. Until confirmation,
  recall may still return both facts.
- **Reuse incremental consolidation.** Feed promoted decisions into the same
  bounded checks as other saves. Keep the existing worker and manual
  `mee_evolve` path for changed memories. When confirmation rules change,
  requeue the episodes in each affected group, including groups previously
  skipped because of legacy edges. Use the existing batch limits and a
  resumable backfill so a drained queue needs no new memory writes. Test
  this by draining the queue under the old rule, applying the change and
  comparing lessons and evidence with a control group that had no edge.

## Alternatives considered

- **Save working state as ordinary memories with a short type.** It mixes
  transient state into recall, which is the noise this record is meant to keep
  out.
- **Inject recent steps at every prompt.** It repeats what the agent's context
  already holds and costs tokens on every turn.

## Consequences

- Recovery and task handoffs share the same record. The file summary can
  outlive it without exposing unrelated task history.
- Transient steps stay out of normal recall. Promotion needs a stable task
  and decision ID so a retried completion cannot save a duplicate.
- Implement task IDs, recovery and handoff views first. Then connect
  promotion to the existing upkeep queue and verify delayed linking,
  project boundaries and the visibility of unconfirmed corrections.
