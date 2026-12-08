# Memory systems benchmark pilot — 2026-12-07

> **Correction (2026-12-08):** the initial Mem0 adapter sometimes returned and scored up to 20 Qdrant rows despite the requested top 10. Its 93/94 any-session and 90/94 all-session figures below are not valid `@10` scores. The normalized same-day rerun truncates every system to ten results and reports Mem0 raw at 91/94 any and 86/94 all. See the [Dec 8 retrieval-quality journal](2026-12-08-longmemeval-retrieval-quality.md) and its paired artifacts for the corrected comparison. The historical pilot numbers remain here only to preserve the run record.

## Result

On the shared LongMemEval-100 subset (94 answerable questions), Mem0 OSS raw-turn retrieval found at least one gold answer session in the top 10 for 93/94 questions (98.94%); MemPalace union did so for 92/94 (97.87%), and Memro hybrid exchange retrieval for 91/94 (96.81%). For questions needing every answer session, the counts were 90/94, 82/94, and 74/94 respectively.

These are pilot retrieval results, not a defensible product ranking. Mem0 was run on December 7; the Memro and MemPalace outputs are a prior December 1 run on the same question subset. Mem0 used raw turns with extraction disabled, so this does not evaluate its normal extracted-memory pipeline. The retrieval representation and indexing configurations differ. Query latency is reported only for the Mem0 run and should not be compared with the older runs.

| System/configuration | Run | Any gold session in top 10 | All gold sessions in top 10 | Query latency |
|---|---:|---:|---:|---:|
| Mem0 OSS, raw turns, `infer=False` | Dec 7 | 93/94 (98.94%) | 90/94 (95.74%) | mean 1,426.7 ms; p50 1,436.6 ms; p95 1,575.7 ms |
| MemPalace union | Dec 1 | 92/94 (97.87%) | 82/94 (87.23%) | not comparable/omitted |
| MemPalace vector | Dec 1 | 91/94 (96.81%) | 79/94 (84.04%) | not comparable/omitted |
| Memro hybrid exchanges | Dec 1 | 91/94 (96.81%) | 74/94 (78.72%) | not comparable/omitted |
| Memro hybrid drawers | Dec 1 | 90/94 (95.74%) | 74/94 (78.72%) | not comparable/omitted |

A separate Codex answer-quality smoke test used six questions, one from each category, with blinded arm labels. It scored Memro 1/6, Mem0 1/6, and MemPalace 3/6. This small pilot is only useful for checking the evaluation path; it cannot support a quality ranking. The per-category outcomes are in the result folder.

## Supermemory attempt

The local self-hosted Supermemory server queued a 12-question pilot and loaded its local BGE embedding model, but indexing did not complete within the timebox. The process reached about 1.9 GB resident memory, so it was stopped to keep the shared WSL machine responsive. It produced no score and is not included in the comparison. The public repository describes its downloadable self-hosted server as a separate, proprietary codebase; the local test therefore did not evaluate the public source repository as a runnable OSS stack. See [Supermemory's self-hosting overview](https://supermemory.ai/docs/self-hosting/overview) and [repository README](https://github.com/supermemoryai/supermemory/blob/main/README.md).

## Method and cost

- Dataset: the same LongMemEval-100 subset used in the prior MemPalace comparison; six questions have no answer and are excluded from scoring.
- Mem0: OSS 2.2.1, `infer=False`, raw user/assistant exchanges, local Qdrant, FastEmbed `all-MiniLM-L6-v2` (384 dimensions), top 10. The 4,767 source sessions yielded 24,637 stored exchange memories. Ingestion took 1,040.2 seconds. No external model/API calls were made.
- Retrieval metric: `any@10` is whether at least one gold answer session appears in the ten retrieved results; `all@10` requires every gold answer session. Mem0 result rows and its summary are preserved next to this write-up. The prior Memro/MemPalace raw output is included with its original Dec 1 date in the filename.
- Answer-quality smoke test: Codex `gpt-6-luna`, high reasoning, blinded system labels, six categories, fixed evidence budget. The generated answer and judge run were local to this account; no provider API key or API billing was used. Full CLI logs and temporary server logs were excluded.
- The temporary Supermemory server and its local generated credentials/logs were removed after confirming its process had stopped. No real provider key was used.

## What the results say—and do not say

This run suggests Mem0's raw-turn setup retrieves all required sessions more often than the dated Memro and MemPalace reference outputs on this subset. It does not show that Mem0's full product is better, nor that Memro outperforms these systems. The six-question answer test is far too small, and Supermemory has no result yet. A fair next comparison should run all three systems from clean state on the same machine, storage budget, question set, top-k/context budget, and answer model/judge; include Mem0's extraction pipeline and a completed Supermemory run, then report paired significance and cost.

Published vendor scores are not directly comparable to this pilot: Mem0 documents different evaluation configurations and proprietary platform optimizations in its [benchmark repository](https://github.com/mem0ai/memory-benchmarks) and [evaluation guidance](https://docs.mem0.ai/core-concepts/memory-evaluation). MemPalace's [benchmark notes](https://github.com/MemPalace/mempalace/blob/develop/benchmarks/BENCHMARKS.md) and [methodology discussion](https://github.com/MemPalace/mempalace/issues/214) also describe different runs and configurations. No vendor-reported headline score is mixed into the table above.

## Reproduce / artifacts

See [`../results/longmemeval/memory-systems-2026-12-07/`](../results/longmemeval/memory-systems-2026-12-07/) for the scored Mem0 rows, aggregate JSON, dated Memro/MemPalace raw retrieval reference, and QA summary. Temporary logs, local filesystem paths, and generated local server credentials are not included.
