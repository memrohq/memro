# Coordination v3 fake worktree benchmark

Run: 2026-12-07, 1 repetition per arm and overlap level, 4 agents, one
worktree per agent. Raw rows are in `results.jsonl`; rerun with
`python bench/coordination/worktrees_v3.py --runs 20`.

| Overlap | Arm | Git merge conflicts | Re-scoped edits | Tasks merged | Time to all merged |
|---|---|---:|---:|---:|---:|
| Low | Control | 0 | 0 | 4/4 | 6.987 s |
| Low | Memro | 0 | 0 | 4/4 | 6.258 s |
| Medium | Control | 1 | 1 | 4/4 | 8.339 s |
| Medium | Memro | 0 | 0 | 4/4 | 5.842 s |
| High | Control | 3 | 3 | 4/4 | 9.777 s |
| High | Memro | 0 | 0 | 4/4 | 6.446 s |

This is a deterministic fake-agent smoke run, not a model benchmark. The fake
Memro agents follow plan-overlap guidance before editing and choose separate
functions; control agents re-scope after Git stops a rebase. It produced one
low-overlap tie and no losses in this single replicate. The time differences
are descriptive only; the run count is too small for inference. The registered
CI run performs 20 repetitions per arm and overlap level. The real Claude Code
and Codex run is not included in these numbers.
