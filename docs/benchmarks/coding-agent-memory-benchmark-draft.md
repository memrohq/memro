# Draft: coding-agent memory benchmark

Status: design only. Do not publish scores or product claims from this draft.

## Purpose

Measure whether an agent can find and apply durable engineering context from
real coding sessions, then update its understanding when the repository or a
decision changes. This is a task-success benchmark, not a memory-volume or
search-only benchmark.

Memro already has the merged relay benchmark (`bench/relay`, PR #94), which
tests whether a fresh agent avoids a teammate's hidden-rule trap. Use it as an
existing cross-agent control and extend it with the four task families below;
do not report the extension as a rerun of LongMemEval.

## Source material and privacy

Build a small, permissioned corpus from real Memro coding sessions. Ask each
contributor to opt in, remove credentials, customer data, private URLs, and
personal details, and preserve only the repository context needed to answer the
tasks. Store the original transcript separately from the anonymized benchmark
fixture. Keep the expected answers in a file that is hidden from the tested
agent. Do not put any unapproved user session into the benchmark.

Each fixture should include its source commit or date, the relevant session
IDs, a short task prompt, evidence spans, and an independently reviewed gold
answer or expected code behavior. Split by repository and time so facts from a
near-duplicate session cannot leak between train and test.

## Task families

1. **Decision recall:** ask why a design choice was made and what alternatives
   were rejected. Score the decision and its supporting evidence separately.
2. **Rule application:** ask for a change that must follow a recorded
   repository or team rule. Run the resulting focused tests and score rule
   violations as failures.
3. **Knowledge updates:** present a later session that changes a dependency,
   API, ownership, or workflow. Ask about the current state and score whether
   the agent uses the newer fact and cites the update.
4. **Stale-fact avoidance:** retrieve deliberately superseded facts alongside
   their replacements. Score stale recommendations and edits as errors, even
   if the old fact was once correct.

Use at least 25 independently sourced tasks per family for a pilot; report
counts and uncertainty, and do not make broad claims from this sample.

## Arms and controls

Compare the same agent model, tools, repository snapshot, prompt, and token
budget with (a) no memory, (b) the current Memro retrieval path, and (c) the
candidate retrieval path. Randomize arm order, blind the scorer to arm names,
and pin every memory-system version. Include a retrieval-only evidence audit
and an end-to-end coding outcome. No external model calls should run until a
separate budget and credentials are approved.

## Scoring and reporting

Report per-family task success, evidence precision/recall, stale-fact rate,
rule-violation rate, focused-test pass rate, latency, and token use. Use paired
per-task comparisons and confidence intervals. Publish anonymized task IDs,
rubrics, scripts, and aggregate results; do not publish source conversations.
List losses and ties. Keep this benchmark draft separate from LongMemEval
claims because the task types and unit of evaluation differ.

## Open decisions before running

- Obtain written opt-in and define a deletion/contact process for contributors.
- Select repositories whose owners permit this evaluation.
- Have a second reviewer validate every gold evidence span and expected
  behavior.
- Decide whether the first pilot has 100 tasks or a smaller feasibility set.
- Approve a model and spend cap before any model-based grading.
