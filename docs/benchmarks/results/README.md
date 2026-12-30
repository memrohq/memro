# Benchmark results

Raw results of every benchmark run, kept next to the write-ups so anyone can
check a number or rerun the report. The write-ups are in
[`../journal/`](../journal/); each run folder here is named as in its post.

Local paths are replaced with `~` and `$TMPDIR`. Server logs (`api.log`) are
left out: they are debugging output, not results. Partial or stopped runs keep
their own names (`*.bak`, `*.partial-*`) and aren't counted in any post.

| Folder | What | Write-up |
|---|---|---|
| `longmemeval/light-rerank-20261230` | Four keyword runs and held-out LoCoMo aggregates | [2026-12-30](../journal/2026-12-30-offline-reranking.md) |
| `longmemeval/light-20261230` | 500 offline keyword questions across four runs | [2026-12-30](../journal/2026-12-30-light-keyword-500.md) |
| `coordination/pilot-20261116` | collision pilot, 3 agents incl. Codex | [2026-11-16](../journal/2026-11-16-coordination-collision-pilot.md) |
| `coordination/launch-20261117` | launch run, 4 arms × 10 | [2026-11-17](../journal/2026-11-17-coordination-collision-launch.md) |
| `coordination/launch-20261117-v2` | rerun with the retry fix | [2026-11-17 §6](../journal/2026-11-17-coordination-collision-launch.md) |
| `coordination/light*-20261117` | runs from the `memro-light` worktree | none yet |
| `coordination/hold10-wait80-20261118` | 10 s holds, 80 s waits | [2026-11-18](../journal/2026-11-18-coordination-land-and-holds.md) |
| `coordination/land-smoke-20261118`, `land-20261118` | the four worktree arms, `memro land` | [2026-11-18](../journal/2026-11-18-coordination-land-and-holds.md) |
| `relay/pilot-20261117`, `pilot2-20261117`, `v2-20261118` | relay: does memory reach the next agent | [2026-11-17](../journal/2026-11-17-relay-benchmark.md) |
| `relay/stage2-clone-20261118`, `stage2-big-20261118` | relay stage 2: a teammate's clone, a 300-fact memory (files arrive with PR #94) | [2026-11-17 §7](../journal/2026-11-17-relay-benchmark.md) |
| `relay/hooks-big-20261118` | relay, big memory: notes vs Memro vs Memro + hooks (files arrive with PR #94) | [2026-11-17 §8](../journal/2026-11-17-relay-benchmark.md) |
| `relay/depth-20261119` | relay, a rule at 25/50/75% of 3,000 facts, 5 arms × 50 | [2026-11-19](../journal/2026-11-19-relay-rule-depth.md) |
| `relay/smoke*` | harness smoke tests | – |
| `longmemeval/*` | LongMemEval runs (`ledger.*.json` lists them per worktree) | [2026-10-23](../journal/2026-10-23-longmemeval-so-far.md), [2026-11-15 baselines](../journal/2026-11-15-baselines-no-memory-and-plain-rag.md), [2026-11-15 evolution](../journal/2026-11-15-evolution-engine-and-contradictions.md) |
| `longmemeval/write-raw-100`, `write-facts-haiku-100` | raw exchanges vs Haiku-extracted facts | [2026-11-22](../journal/2026-11-22-longmemeval-model-writes.md) |
| `github-history/run-20261122`, `run-slim-20261122` | GitHub history: gh vs Memro connector recall vs facts, 30 questions × 4 arms; then gh vs Memro with all tools vs 3 tools | [2026-11-22](../journal/2026-11-22-github-history.md) |
| `locomo/locomo-openai` | LoCoMo scores | none yet |
| `longmemeval/memory-systems-2026-12-07` | Mem0 raw retrieval run, dated Memro/MemPalace retrieval reference, and 6-question Codex QA smoke test; Supermemory pilot stopped before scoring | [2026-12-07](../journal/2026-12-07-memory-systems.md) |
| `longmemeval/retrieval-quality-2026-12-07`, `retrieval-quality-2026-12-08` | retrieval-diversity, context, temporal/update, decomposition, reranking and abstention arms; same-day Memro/Mem0/MemPalace comparison (Dec 8 Mem0 top-10 scores corrected) | [2026-12-08](../journal/2026-12-08-longmemeval-retrieval-quality.md) |
| `longmemeval/reproduce-2026-12-08` | one-script rerun of the Memro/Mem0/MemPalace retrieval comparison on macOS | [2026-12-09](../journal/2026-12-09-reproduce-retrieval-comparison.md) |

Print a coordination or relay table again with the harness's `--report`:

    python3 bench/coordination/run.py --report docs/benchmarks/results/coordination/land-20261118/results.jsonl
    mcp/.venv/bin/python bench/relay/run.py --report docs/benchmarks/results/relay/v2-20261118/results.jsonl

A file named `<name>.<worktree>.<ext>` is a run of the same name from another
worktree whose results differ.
