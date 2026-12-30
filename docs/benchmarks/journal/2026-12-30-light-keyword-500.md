# Offline keyword retrieval across 500 LongMemEval questions

On 2026-12-30 we compared npm `memro-cli@0.1.23` with [PR #607](https://github.com/memrohq/memro/pull/607).
The first version of the PR lost a hit on a question about events **before today**.
The date boost had treated today as the requested day. Commit `e52c486f3`
excludes range boundaries and negations from that boost. The corrected build
matched the release on every recorded evidence rank. It still missed the
95% top-three target by 73 questions.

## What the numbers cover

We ran LongMemEval-S cleaned locally with Node 24 on macOS. We paired adjacent
user and assistant turns, split long exchanges at 9,500 characters and built a
fresh in-memory keyword index for each question. There were 124,577 indexed
chunks across 500 histories. No models, inference fees or hosted services were
involved in scoring. This measures ranking before MCP result formatting.
The earlier ten-question PostgreSQL and hybrid comparison used a different
engine and sample.

A **hit** means at least one marked exchange appeared in the first k results.
**Evidence recall** is the mean fraction of distinct marked texts retrieved per
question. A repeated text can earn credit only once. Neither metric measures
answer correctness. For the other 21 questions there was no marked evidence.
All 21 returned ten candidates, so a downstream answerer still needs to
recognize when evidence is missing. These 21 are excluded from the denominators.

| Offline keyword ranker | First hit at 1 | Hit at 3 | Hit at 10 | Mean evidence recall at 3 |
|---|---:|---:|---:|---:|
| 0.1.23 | 281/479 | 383/479 | 449/479 | 66.6% |
| Initial PR, `fa9cc45c7` | 280/479 | 382/479 | 449/479 | 66.5% |
| Corrected PR, `e52c486f3` | 281/479 | 383/479 | 449/479 | 66.6% |
| Experimental shorter questions | 286/479 | 392/479 | 453/479 | 66.9% |

Only 261 of 479 scored questions had **all** marked evidence in the first
three results on the corrected PR. For questions spanning multiple sessions,
the first three hits recovered 49.0% of marked evidence on average.

| Category | Corrected PR hit at 3 | Shorter questions hit at 3 |
|---|---:|---:|
| Preference | 16/30 | 16/30 |
| Temporal reasoning | 94/132 | 99/132 |
| Multiple sessions | 97/125 | 100/125 |
| Knowledge update | 65/72 | 67/72 |
| Single user session | 59/64 | 58/64 |
| Single assistant session | 52/56 | 52/56 |

## Where to focus next

The experimental query rewrite removes phrases such as “how many different”
to prioritize subject terms. It gained 12 top-three hits and lost three
(`0862e8bf`, `7024f17c`, `67e0d0f2`). We designed it after inspecting misses
on this dataset. It remains a benchmark experiment and needs held-out
validation. Preference retrieval is the weakest category. A follow-up should
measure whether a model can connect a preference to a differently worded
request, then check for contrary evidence before answering.

## Reproduce

Use the cleaned LongMemEval-S JSON file as `$DATA` and run these commands
from the checkout containing this benchmark. The fetch retrieves two earlier
versions of #607 that are absent from the squash merge. It assumes `origin`
points to `memrohq/memro`. The script writes only question
IDs, categories, counts and evidence ranks. Each run prints a summary to stderr.

```sh
export TZ=UTC
work=$(mktemp -d)
npm install --prefix "$work" --ignore-scripts memro-cli@0.1.23
git fetch --depth=1 origin fa9cc45c7d09ffec1809cf6246474d5be3c95be9 e52c486f39c9ecddff770e3e05f801eb04c751c6
git show fa9cc45c7:cli/src/local-search.js > "$work/initial.mjs"
git show e52c486f3:cli/src/local-search.js > "$work/fixed.mjs"
node cli/bench/light-retrieval.mjs "$DATA" "$work/node_modules/memro-cli/src/local-search.js" > "$work/released.jsonl"
node cli/bench/light-retrieval.mjs "$DATA" "$work/initial.mjs" > "$work/pr607.jsonl"
node cli/bench/light-retrieval.mjs "$DATA" "$work/fixed.mjs" > "$work/fixed.jsonl"
MEMRO_BENCH_FOCUS=1 node cli/bench/light-retrieval.mjs "$DATA" "$work/fixed.mjs" > "$work/topic.jsonl"
```

[Per-question results](../results/longmemeval/light-20261230/)
include each run in input order. The baseline and corrected files are identical.
