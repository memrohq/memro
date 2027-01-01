# Coordination benchmarks

Do several coding agents on one repository collide less with Memro? These
scripts measure it. Results from outside the team are welcome, whatever they
show: open an issue with the output.

See the [ten-agent acceptance map](reliability.md) for offline team checks,
replay commands and the limits of single-host evidence.

## Reproduce

Needs git, Python 3.10+ and Node 18+. The semantic benchmark also needs
Go 1.26+ (https://go.dev/dl). No API keys, no account and no database.

```bash
git clone https://github.com/memrohq/memro.git && cd memro
```

**Collisions with scripted agents** (the run CI does, about a minute for 20 runs):

```bash
python3 bench/coordination/worktrees_v3.py --runs 20 --seeds 101 202 303 404 505 606 707 808 909 1001 1102 1203 1304 1405 1506 1607 1708 1809 1910 2011 --out bench/runs/coordination/worktrees-v3/results.jsonl
```

Each line of `results.jsonl` is one run of one arm: `merge_conflicts`,
`wasted_edits`, `tasks_landed` and `all_merged_seconds`.

**Semantic conflicts** (precision and recall of warnings about changed
functions, routes, columns and environment variables):

```bash
node bench/coordination/semantic.mjs --check --out bench/runs/coordination/semantic/results.json
```

**With real agents** (Claude Code and Codex, which bill their own API usage):

```bash
python3 bench/coordination/run.py --agents launch --runs 10
python3 bench/coordination/run.py --report bench/runs/coordination/<run>/results.jsonl
```

Earlier runs and what they found are in
[docs/benchmarks/journal](../../docs/benchmarks/journal/README.md).
