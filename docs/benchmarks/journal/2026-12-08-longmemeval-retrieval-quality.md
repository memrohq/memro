# 2026-12-08: LongMemEval retrieval quality and same-day comparison

- **Date:** 2026-12-08
- **Server revision used for measured arms:** base commit `72fdf61` plus the then-uncommitted retrieval patch. The patch was rebased onto current `main` (`9b7b853`) after those runs; the result artifacts are not a fresh run of the rebased tree.
- **Dataset:** fixed LongMemEval-100 subset; 94 answerable and 6 unanswerable questions
- **Retrieval:** top 10, same question IDs and gold session annotations; local MiniLM embeddings for Memro and Mem0; no answer model or paid inference
- **Cost:** $0 in provider API calls

## What changed

The retrieval path now supports a configurable per-session cap (default 2), a 50-candidate MMR pass, session-grouped chronological context with neighboring turns, event-time filters, save-time contradiction links, optional query decomposition and an optional local ONNX cross-encoder endpoint. A configurable similarity floor supports abstention, but remains off by default because this 100-question subset is too small to calibrate a production threshold. New defaults and endpoints remain backward-compatible with existing search results.

The cross-encoder and decomposition are feature-gated experiments, not selected defaults. On this subset, decomposition changed 4 exact-answer outcomes (3 wins, 1 loss; exact McNemar p=.625); the local cross-encoder produced no paired outcome changes. Save-time updates and the time/update arm produced no paired retrieval changes. These results do not justify enabling those options by default.

## Memro before and after

| Metric (94 answerable) | Same-day baseline | MMR + session context | Paired result |
|---|---:|---:|---|
| Any gold session in top 10 | 91/94 | 94/94 | 0 baseline-only, 3 new-only; p=.25 |
| All gold sessions in top 10 | 74/94 | 86/94 | 0 baseline-only, 12 new-only; p=.000488 |
| All exact answer exchanges directly in top 10 | 61/94 | 45/94 | 19 baseline-only, 3 new-only; p=.000855 (regression) |
| All exact answer exchanges in grouped context | — | 65/94 | vs baseline direct: 9 baseline-only, 13 context-only; p=.523 |
| Mean distinct sessions in top 10 | 4.44 | 7.56 | +3.12 |
| Search latency p50 / p95 | 409 / 582 ms | 498 / 779 ms | +89 / +197 ms |

The MMR pass achieves the diversity goal (at least 8 distinct sessions on the multi-session category; mean 8.0) and improves all-session coverage. It also displaces answer-bearing turns: direct exact-answer coverage falls from 61 to 45. Grouping each matching session with chronological neighboring turns recovers 20 of the 22 MMR direct losses; context exact coverage is 65/94. The context result is a retrieval-evidence proxy, not an evaluated answer score.

| Category | n scored | Baseline any / all sessions | MMR any / all sessions | MMR direct / context exact exchanges |
|---|---:|---:|---:|---:|
| Knowledge update | 16 | 15 / 13 | 16 / 15 | 9 / 11 |
| Multi-session | 25 | 24 / 13 | 25 / 20 | 5 / 10 |
| Single-session assistant | 11 | 11 / 11 | 11 / 11 | 9 / 11 |
| Single-session preference | 6 | 6 / 6 | 6 / 6 | 2 / 6 |
| Single-session user | 10 | 10 / 10 | 10 / 10 | 9 / 10 |
| Temporal reasoning | 26 | 25 / 21 | 26 / 24 | 11 / 17 |

For category denominators and paired tests, use the JSON comparison artifacts. Two multi-session questions and four user questions are unanswerable or excluded from answerable scoring as encoded by the benchmark; the table reports scored denominators.

## Same-day systems comparison

| System | Any gold session @10 | All gold sessions @10 | Mean distinct sessions @10 | p50 retrieval latency |
|---|---:|---:|---:|---:|
| Memro baseline | 91/94 | 74/94 | 4.44 | 409 ms |
| Memro MMR + context | 94/94 | 86/94 | 7.56 | 498 ms |
| Mem0 OSS raw turns (`infer=False`) | 91/94 | 86/94 | 4.53 | 2,043 ms |
| MemPalace raw, session-level retrieval | 93/94 | 89/94 | 10.00 | 2,824 ms including its build/search path; not comparable to Memro query-only latency |

Against Mem0 raw, MMR+context has 3 any-session wins and 0 losses (p=.25); all-session results are a tie in aggregate (86 each; 3 wins and 3 losses, p=1). Against MemPalace, any-session is 1 vs 0 in MemPalace's favor (p=1); all-session is 4 MemPalace-only vs 1 Memro-only (p=.375). Neither comparison is statistically significant. MemPalace's ten distinct sessions are inherent in its session-level retrieval unit, so diversity is not directly comparable to chunk-level retrieval.

### Category comparison: all-session coverage

| Category | Memro MMR/context | Mem0 raw | MemPalace raw |
|---|---:|---:|---:|
| Knowledge update (16) | 15 | 16 | 16 |
| Multi-session (25 answerable) | 20 | 20 | 22 |
| Single-session assistant (11) | 11 | 11 | 11 |
| Single-session preference (6) | 6 | 6 | 6 |
| Single-session user (10 answerable) | 10 | 10 | 10 |
| Temporal reasoning (26) | 24 | 23 | 24 |

The external systems' category paired tests and any-session scores are in the JSON artifacts. No answer-generation model or blinded judge was used, so these are evidence-retrieval measurements only.

## Measurement correction and limits

The Dec 7 Mem0 adapter summarized up to 20 Qdrant results even when asked for top 10. That made the earlier 93/94 any and 90/94 all figures invalid as `@10`. The Dec 8 normalized artifact explicitly truncates Mem0 to ten rows: corrected result is 91/94 and 86/94. The older Dec 7 journal is retained as an audit note and now points to this correction. Mem0 used raw exchanges with extraction/inference disabled; no provider key was used. A Mem0 extraction run was not completed because it requires model inference. Supermemory indexing was stopped at 12 questions after reaching about 1.9 GB resident memory; it has no score and is excluded. WSL stayed within the 4 GB budget by running systems serially.

We did not run all 500 LongMemEval questions or an answer model/blinded judge. This is therefore a same-day retrieval comparison on a 100-question subset, not a product ranking or an answer-quality result. Matching top-k and gold labels does not make the systems' storage units, embedding models, build costs, or latency paths identical.

## Abstention calibration

At similarity floor `.35`, the system returned no results for all 6 unanswerable questions, but also abstained on 18/94 answerable questions and retained a gold session for only 73/94. Keep the default floor at zero; the subset cannot justify a calibrated threshold. The per-threshold retention curve is recorded in each run summary.

## Reproduce and artifacts

Run artifacts are in [`../results/longmemeval/retrieval-quality-2026-12-08/`](../results/longmemeval/retrieval-quality-2026-12-08/). They include baseline and MMR/context rows, summaries, paired comparisons, corrected Mem0 top-10 rows, and sanitized MemPalace top-10 session IDs. The full MemPalace retrieval dump is stored outside the repository because it includes corpus text. The retrieval harness and local model helpers are under `bench/longmemeval/`.

## Next

1. Validate the evidence/context representation with a preregistered answer-generation and blinded-judge run before choosing a default ranking blend.
2. Repeat on the full 500 questions if local memory permits, or split into documented deterministic batches.
3. Run Mem0's extracted-memory mode only when a no-cost local inference route is available; rerun Supermemory only with a measured memory budget that can finish indexing.
4. Tune MMR to preserve exact answer turns and test any threshold on a separate held-out set.
