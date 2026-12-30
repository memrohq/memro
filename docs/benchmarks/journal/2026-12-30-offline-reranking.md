# Reranking the first twenty offline matches

On 2026-12-30 the offline keyword ranker found marked evidence among the
first three results on 407 of 479 scored LongMemEval-S questions, up from
383. A separate LoCoMo comparison found a smaller gain of seven questions
out of 1,531. Neither result meets a 95% top-three goal.

## Why try a second pass?

Of the 96 previous top-three misses, 66 had relevant evidence at positions
four through ten. We kept the keyword index and the existing visibility,
correction and project checks. For natural questions, the new pass reduces
the influence of generic counting phrases and looks for subject terms close
together in the best twenty visible candidates. For first-person questions
about paired exchanges, it gives more weight to the user's own account than
to a suggestion in the reply. Search still returns the requested number of
hits. The Lite tool descriptions and offline guidance together measured
198 tokens with the same compact serialization as the previous 207.

## Development results

We used the [same 500 questions and exact evidence scoring](2026-12-30-light-keyword-500.md).
The 21 unmarked questions stay out of the denominator. All retrieval runs
were local on macOS with Node 24, without downloaded models or API charges.
These scores measure keyword retrieval. Hybrid ranking has separate unit
coverage, but we have no corresponding 500-question hybrid result.

| Run | First hit | Hit in first 3 | Mean evidence recall at 3 | Hit in first 10 |
|---|---:|---:|---:|---:|
| baseline313, PR #607 at 313f14ebb | 281 | 383 | 66.6% | 449 |
| rank1, proximity and speaker weighting | 308 | 404 | 70.1% | 453 |
| rank2, additional preference words | 308 | 404 | 70.0% | 455 |
| rank3, ordinary ranking for advice | 307 | 407 | 70.5% | 454 |

The first two variants reduced preference hits from 16 to 14 of 30. We
dropped the preference-word heuristic and skipped the new pass for requests
for advice. The final variant gained 26 top-three hits and lost 2.
Multi-session hits improved from 97 to 107 of 125, temporal questions from
94 to 104 of 132, knowledge updates from 65 to 69 of 72 and preferences
from 16 to 17 of 30. Single-session user questions dropped from 59 to 58
of 64. Assistant questions held at 52 of 56. We inspected development
misses, so the improvement on these questions can overstate generalization.

## Independent check

We fixed the ranking changes before running LoCoMo. We used one memory per
dialogue turn, included captions, excluded the adversarial category and
scored only questions with at least one resolvable evidence ID. We retained
only aggregates. Top-three hits went from 772/1,531 (50.4%) to 779/1,531
(50.9%). Mean evidence recall at three rose from 45.2% to 45.7%. The small
difference warrants further validation. Neither benchmark evaluated
generated answers or the ability to abstain when relevant evidence is absent.

## Reproduce the baseline and final variant

Use the public datasets described in the [LoCoMo runner](../../../bench/locomo/run_locomo.py)
and [earlier comparison](2026-12-30-light-keyword-500.md). Set `$LONGMEMEVAL`
and `$LOCOMO` to the two local JSON paths. Run from the repository root.
The merged version of #607 contains the identical baseline ranker.

```sh
export TZ=UTC
work=$(mktemp -d)
git show 7ed569ed9:cli/src/local-search.js > "$work/before.mjs"
node cli/bench/light-retrieval.mjs "$LONGMEMEVAL" "$work/before.mjs" > "$work/baseline313.jsonl"
node cli/bench/light-retrieval.mjs "$LONGMEMEVAL" > "$work/rank3.jsonl"
node cli/bench/light-holdout.mjs "$LOCOMO" "$work/before.mjs"
uv run cli/bench/local-context.py
```

[Results for all four development runs and the held-out comparison](../results/longmemeval/light-rerank-20261230/)
contain no conversation text.
