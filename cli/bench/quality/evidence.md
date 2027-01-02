# Where did the evidence disappear?

From the repository root, run `node cli/bench/quality/evidence.mjs` and
`node --test cli/test/quality-evidence.test.js`. These five development
cases use the offline Node keyword ranker and recall budget function in
memory. They need no account, model, real repository content or coordinator.

The trace records the one-based rank before and after packing for each
required source line. A match requires project, repository, revision,
source ID and exact text at the labelled lines. Multiple copies of one
source cannot satisfy a two-source answer. The project canary and replaced
policy must be absent even when all required sources are present.

## First observation on ef86d502d2

| Question | Required ranks before packing | Kept at 180 | Kept at 512 |
| --- | --- | --- | --- |
| Billing caller | 1 | Yes | Yes |
| Change impact and regression test | 1 and 4 | Caller only | Both |
| Retry policy | 1 | Yes | Yes |
| Payout cutover | 2 | No | Yes |
| Indirect wording about duplicate withdrawals | Absent | No | No |

The numbers are estimated token budgets for serialized results, including
the synthetic metadata. The missing test and the long checklist both
survive retrieval. The checklist cannot fit as a whole at 180. Moving it
up the ranking alone would still lose the labelled line. The indirect
question needs a better candidate before any packing change could help.

## Reading the trace

- `at3`, `at5`, `retrieved` and `context` report whether **every** required
  span survived each cut. `missingAt` reports the first failed stage.
- The two snapshots are the ranked candidates and the return value of
  `fitRecallBudget`. This does not capture an actual model prompt or grade
  a reader. A complete context means that the source lines are available.
- The repository and revision fields here are synthetic scorer inputs.
  Correct scoring of an unfamiliar revision does not prove production
  authorization, revision filtering or cross-engine parity.
- Keep the same candidate and context budgets across experiments. Compare
  ordinary ranking, diversity alone and directed dependency selection.
  A candidate that pushes out required evidence is a regression even when
  more relationships are shown. Record the exact action separately when
  evaluating a real agent. A past handoff is never proof of a live claim.

These fixtures help debug ranking and packing. Use unseen repositories and
independent action labels for product decisions. No graph or embedding
accuracy can be inferred from the five cases.
