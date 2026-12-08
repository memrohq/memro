# 2026-12-09: One Script to Reproduce the Memro, Mem0 and MemPalace Comparison

- **Date**: 2026-12-08 (run), 2026-12-09 (write-up)
- **Server Commit**: `15b011b` (main)
- **Script**: `bench/longmemeval/reproduce_retrieval_comparison.sh`
- **Dataset / Subset**: LongMemEval_S cleaned, `subset_100.json` (94 answerable)
- **Machine**: MacBook (Apple silicon), Python 3.11, Docker, under other load
- **Versions**: mem0ai 2.2.1, mempalace 3.12.0, fastembed 0.9.1, qdrant-client 1.20.0, chromadb 1.5.9 (full list in `pip-freeze.txt`)
- **Cost**: $0 (local MiniLM embeddings, no model calls)

## 1. Goal

The [2026-12-08 comparison](2026-12-08-longmemeval-retrieval-quality.md) ran from hand-started steps on WSL. Nobody outside could rerun it. This post checks that one script, run from a clean checkout on a Mac, gives the same numbers.

## 2. What the script does

Downloads the dataset if needed, makes a venv, starts pgvector and a local embedding server, builds the Memro API from the checkout with the Dec 8 MMR settings, then runs Memro (`retrieve_only.py`), Mem0 raw (`mem0_full_500.py` on a 100-question file) and MemPalace 3.12.0 (its own `benchmarks/longmemeval_bench.py` from the v3.12.0 tag, raw mode, session granularity). It prints any/all sessions in the top 10 and exact McNemar p-values. Saved rows hold IDs only.

Fixes needed on the way: `retrieve_only.py` read free RAM with a Linux-only call (now uses `vm_stat` on macOS); the cached `pgvector:pg16` image was broken on this Mac, so the image is pinned to `0.8.1-pg16`.

## 3. Results

| System | Any session @10 | All sessions @10 | Dec 8 (any / all) |
|---|---|---|---|
| Memro (main, MMR) | 93/94 | 88/94 | 94/94 / 86/94 |
| Mem0 raw | 91/94 | 86/94 | 91/94 / 86/94 |
| MemPalace raw | 93/94 | 89/94 | 93/94 / 89/94 |

- Memro vs Mem0: any 2–0, all 2–0, p = 0.5 both.
- Memro vs MemPalace: any 1–1, all 3–4, p = 1.0 both.
- Memro direct exact-answer exchanges in the top 10: 58/94 (Dec 8: 45/94). The script does not measure grouped context.
- Memro search latency p50 / p95: 2,421 / 5,899 ms. The Mac was heavily loaded; do not read this as a latency result.

## 4. Analysis

Mem0 and MemPalace reproduce exactly. Memro moved: on any-session it lost `gpt4_8279ba03` (temporal) and gained `f4f1d8a4_abs`; on all-session it lost 2 and gained 5. The Dec 8 numbers came from the PR branch on WSL; this run is merged main on macOS, so small ranking differences are expected. Not chased further.

The conclusion is unchanged: no difference between the three is statistically significant. Memro is level with Mem0 and MemPalace on retrieval, not ahead.

## 5. What's Next

- Run the script on a quiet Linux machine to confirm Memro's numbers.
- Answer and judge on the same retrieval, so the comparison covers answer quality, not just retrieval.

Results: [`../results/longmemeval/reproduce-2026-12-08/`](../results/longmemeval/reproduce-2026-12-08/).
