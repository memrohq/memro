# Where did the evidence disappear?

This development gate exercises the Node offline keyword ranker and JSON
budget function in memory. No model, account, checkout contents or running
coordinator are needed. The experimental packer lives outside the distributed
CLI. It does not change normal recall, graph retrieval or prompts.

From the repository root, run

```sh
node --test cli/test/quality-evidence.test.js
node cli/bench/quality/evidence.mjs --timing
node cli/bench/quality/evidence.mjs --trace
# With the Blood compiler on PATH
node --test blood/standalone/evidence.test.mjs
```

The CLI test suite discovers the first test file. The existing experimental
Blood matrix runs the standalone test when Blood changes. Blood computes
integer utility scores from a single batch of numeric features. Node
identifies features, orders candidates and assembles the final JSON in
both runs. The parity test compares the scores and serialized result objects
at three budgets, with and without excerpts. This is scorer parity, not a
benchmark of the standalone Blood search engine.

## What the numbers mean

The original five cases and 19 additional five-question scenarios contain
133 labelled source spans. Related questions share small synthetic corpora.
These are development fixtures used while adjusting the heuristic.
They are neither independent samples nor held-out product results.

- Search returns up to 15 candidates. A reference requires the project,
  repository, revision, source ID and exact text at its one-based lines.
  Multiple copies of one source cannot satisfy a two-source answer.
- Pack uses these same rows without seeing labels. Cost is the size of
  serialized JSON including attribution, estimated at four bytes per token.
  The control uses the existing whole-note packer. The rank experiment
  protects its first fitting hit, favors requested roles such as caller,
  test, constraint and decision, and compares role coverage before dropping
  a fitting row. The cost penalty is capped. Its weights are provisional.
- Preview also permits an explicitly marked excerpt with the original line
  number for a narrowly structured checklist. It must have a repeated
  boilerplate line and only one other matching instruction. Independent
  qualifiers prevent excerpting. This does not establish that arbitrary
  prose can be safely shortened.
- The optional reader adapter sees the query and final serialized page
  only. It may return an independently graded correctness flag and exact
  references. No reader is called by default. A missing grade stays null.
  A wrong answer with complete context is a candidate for reader analysis.
  It does not prove a particular cause.
- Coverage divides retained required spans by retrieved required spans
  (null for zero retrieved). Retention divides by all available required
  spans. Aggregate ratios use totals. Complete means every required span
  survived for that question. A trace includes both ranks and the earliest
  missed stage. These synthetic scope fields exercise the evaluator.
  Production permission enforcement needs separate tests.

## Paired observation on ef86d502d2

| Budget | Mode | Complete questions | Retrieved | Retained | Coverage | Retention |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 180 | Baseline | 92/100 | 131 | 125 | 95.4% | 94.0% |
| 180 | Role ranking | 95/100 | 131 | 128 | 97.7% | 96.2% |
| 180 | Ranking and previews | 98/100 | 131 | 131 | 100% | 98.5% |
| 512 | All three modes | 98/100 | 131 | 131 | 100% | 98.5% |

At 180, three multi-source cases improved through ordering and three
oversized checklists through excerpts. The indirect withdrawal question and
the tenant cache decision still missed a source in search. Neither is
recoverable through packing. The tests also compare each retained source at
96, 128, 180, 256 and 512, so a win cannot hide a loss on another question.

A local Node 24 run with 500 timed samples per arm at 180 gave p50/p95
of 0.0050/0.0101 ms for the control and 0.0072/0.0528 ms with previews.
The packed pages used 55,861 and 56,123 bytes total respectively. Timing
excludes startup, search, Blood process execution and answer generation.
Use these figures to reproduce the experiment, not to set a machine-specific
CI timing threshold. Evaluate unseen repositories, real prompt delivery,
independent actions and permission isolation before considering rollout.

## Transfer check on real commit messages

Run `node cli/bench/quality/evidence-history.mjs` from a full checkout.
This uses the same pre-existing GitHub-history labels as the quality suite.
For an optional additional check, prepare two public metadata snapshots
outside your checkout and pass their paths in the documented order.
The evaluator consumes only these local JSON files. It never executes
project code or contacts GitHub.

```sh
snapshots=$(mktemp -d)
for pair in p-limit:a8a6fbec4e0e866d6d779b10889bb4f5567e70eb ky:1feef4d0774c3704a5bf1e36f3c9f4e10367b72a
do
  name=${pair%:*}
  gh api "repos/sindresorhus/$name/commits?sha=${pair#*:}&per_page=100" \
    -q '[.[] | {id:.sha, content:.commit.message, created_at:.commit.committer.date}]' > "$snapshots/$name.json"
done
node cli/bench/quality/evidence-history.mjs "$snapshots/p-limit.json" "$snapshots/ky.json"
```

The packer was unchanged for the transfer check. At 75afffee70, Memro
history had 26 available labels among 30 questions. 21 were retrieved.
Both packers retained the expected commits on 15 of 26 questions at 180
and 18 of 26 at 512. Both retained all required commits on six questions
each for [p-limit](https://github.com/sindresorhus/p-limit/tree/a8a6fbec4e0e866d6d779b10889bb4f5567e70eb)
and [ky](https://github.com/sindresorhus/ky/tree/1feef4d0774c3704a5bf1e36f3c9f4e10367b72a)
at both budgets. No paired gains or losses were observed. The external
questions were written after inspecting the subjects. These small,
easily matched cases are a transfer smoke test, not an independent
blind evaluation. Commit IDs cannot establish whether the exact answer
was present or used. Keep this comparison separate from span retention.
