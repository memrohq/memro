# Coordination v3 fake worktree benchmark

Run: 2026-12-07, five paired replicates, fixed seeds 101, 202, 303, 404,
505; four fake agents, one worktree per agent. Raw measurements are in
`results.jsonl`.

| Overlap | Arm | Merge conflicts | Wasted edits | Tasks merged | All-merged seconds, median [min–max] | Paired time wins / losses / ties |
|---|---|---:|---:|---:|---:|---:|
| Low | Control | 0 | 0 | 20/20 | 4.158 [4.012–4.411] | — |
| Low | Memro | 0 | 0 | 20/20 | 3.975 [3.816–4.949] | 3 / 2 / 0 |
| Medium | Control | 5 | 5 | 20/20 | 4.990 [4.476–5.557] | — |
| Medium | Memro | 0 | 0 | 20/20 | 4.981 [4.298–6.295] | 3 / 2 / 0 |
| High | Control | 15 | 15 | 20/20 | 7.003 [6.465–8.446] | — |
| High | Memro | 0 | 0 | 20/20 | 4.330 [4.068–5.240] | 5 / 0 / 0 |

Each replicate merged all four tasks. Low-overlap outcomes tied on conflicts,
wasted edits, and completion; Memro was faster in three paired timings and
slower in two. At medium overlap, conflicts and wasted edits were lower with
Memro, while paired times were three wins and two losses. At high overlap,
Memro had fewer conflicts and wasted edits in all five replicates and was
faster in all five. These are deterministic fake-agent results, not model
quality or production-team estimates. The fake Memro agents follow plan
guidance before editing; control agents re-scope after Git stops a rebase.
The real Claude Code/Codex run remains to be performed by the lead.

Reproduce with:

```sh
python bench/coordination/worktrees_v3.py --runs 5 --seeds 101 202 303 404 505 --out bench/runs/coordination/20261207-worktree-v3-five/results.jsonl --state-dir bench/runs/coordination/20261207-worktree-v3-five/state
```
