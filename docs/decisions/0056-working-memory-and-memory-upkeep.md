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

Long-term memory has its own upkeep problem. `Evolve` folds recent episodes into
one semantic memory per project and links contradicting facts with "updates"
relations, so search ranks the older fact down. It runs only when an agent calls
`mee_evolve`, and it compares up to 300 facts pairwise (about 45,000 pairs)
each time. In practice contradictions stay unlinked until someone thinks to ask.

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
- **Scoped to a task or branch.** Its key is the task ID when there is one,
  else the repo and branch. It never appears in ordinary recall, so it cannot
  crowd out long-term memories.
- **Shown at three moments only:** after a compaction, when another agent is
  handed the task, and when a session starts on that branch. Not at every
  prompt: inside a live session the agent's own context already holds it.
- **Bounded.** A fixed number of short lines, oldest steps dropped first, and
  shown within a token budget (about 300 tokens), with secrets redacted as
  status text is today.
- **It expires.** A task's working memory ends a few days after the task is
  done or its branch merges, and after a longer idle time otherwise.
- **Decisions are promoted.** When the task finishes, lines marked as decisions
  or rules become long-term memories in the project (ADR 0044); the rest is
  dropped. The agent or person can still save anything else by hand.

The status, handoff notes and recovery note become views of this record rather
than separate stores.

### 2. Long-term upkeep: incremental and automatic

- **Check each new memory as it is saved.** Compare it only with its nearest
  existing memories in the same project (by embedding and keywords), not with
  every pair. A likely contradiction gets an "updates" link at once, using the
  existing possible-update rules.
- **Run consolidation in the background.** Fold new episodes on a schedule per
  account, so it no longer waits for `mee_evolve`. The tool stays for an
  immediate run.
- **Bound the work by what changed:** only memories added or edited since the
  last run, with the same per-run caps as today.
- **Prefer the newer fact, never delete.** The older one is ranked down and kept
  for "what did we use before?" questions, as search already does with
  superseded memories.

## Alternatives considered

- **Save working state as ordinary memories with a short type.** It mixes
  transient state into recall, which is the noise this record is meant to keep
  out.
- **Inject recent steps at every prompt.** It repeats what the agent's context
  already holds and costs tokens on every turn.
- **Keep Evolve on demand and make it faster.** Faster still means stale facts
  stay unlinked until someone asks.

## Consequences

- One record replaces three overlapping ones, so a handoff, a compaction and a
  new session all read the same thing.
- Recall gets cleaner as transient notes move out of long-term memory; the
  memory guidance tells agents to stop saving status as memories.
- Saving a memory gains a nearest-neighbour check. It must stay within the
  save's current latency budget, or move to a queue.
- Background consolidation needs a job runner per account, with limits so a
  large account cannot starve the others.
- Steps, in order: the working-memory record and its views; promotion at
  finish; the save-time contradiction check; background consolidation.
