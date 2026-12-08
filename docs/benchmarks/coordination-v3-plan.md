# Coordination benchmark v3: plan and pass bars

Original protocol written 2026-11-18. The worktree protocol below was added
2026-12-07 before running its benchmark. Whatever comes out is published,
including ties and losses.

## Worktree protocol (registered 2026-12-07)

### Question

Does Memro coordination improve how a set of agents lands overlapping work
from separate worktrees, compared with the same agents and Git workflow without
Memro? This run is separate from the older shared-folder and shop-fixture
results; those numbers are not evidence for worktree performance.

### Participants and repository

- Use **N = 4 agents**, one Git worktree and one branch per agent, on a real
  repository with a pinned commit and recorded remote URL.
- Give agents parallel tasks with low, medium and high overlap. Include at
  least one pair that edits the same function and one pair that edits adjacent
  but mergeable hunks. Keep the task text, starting commit, branch order and
  tool/model versions fixed across arms.
- The CI run uses fake agents that make the registered edits and follow the
  same task state machine. It validates instrumentation and detector behavior;
  it is not evidence about model behavior. The deterministic harness in
  `bench/coordination/worktrees_v3.py` has each fake Memro agent follow a plan
  overlap before editing and select a separate function; control agents
  re-scope only after Git reports a rebase conflict. This measures the
  registered best-case response to actionable guidance, not spontaneous model
  behavior. The C7 replay separately checks a real conflict before the second
  agent commits.
- Run one local end-to-end replicate with real Claude Code and Codex agents if
  both CLIs and credentials are available. Record which agent ran each task.
  If either is unavailable, publish that as not run; do not replace it with a
  fake result or estimate.

### Arms

1. **Control:** four worktrees, ordinary Git rebases and fast-forwards, no
   Memro coordination.
2. **Memro:** same worktrees and tasks; use `memro plan`, live conflict
   prediction, inbox notices and `memro land`.

Interleave arm order across independent repetitions. Do not change task
assignments after seeing a run's conflicts.

### Measures and definitions

- **Merge conflicts:** distinct conflicted file/hunk pairs reported by Git
  during each landing sequence. Report both total and runs with at least one.
- **Duplicated/wasted edits:** edits that must be discarded or substantially
  rewritten after a conflict, plus edits duplicated by two agents implementing
  the same task. Count changed lines and report the human-reviewed task list.
- **Time to all merged:** wall time from the first agent start to the last
  branch fast-forwarded to the target. Include rebase resolution and test
  reruns; exclude setup and model startup. Report median, min-to-max spread,
  and each run for conflicts, wasted edits, and elapsed time.
- Also report tasks landed, tests passed, number of rebases, agent minutes spent
  resolving conflicts, and infrastructure/model failures.
- A **tie** means both arms land all assigned work with the same conflict and
  wasted-edit counts; time differences are still reported. A **loss** is any
  run where Memro is worse on a primary measure. Publish all ties, losses,
  failed runs and raw logs; do not omit outliers.

### Run count and reporting

- CI fake-agent benchmark: 20 repetitions per arm and overlap level, run by
  `.github/workflows/ci.yml` and retained as a workflow artifact.
- Real-model local benchmark: one paired run per arm, with the same four task
  assignments. This is exploratory and has no confidence interval.
- Save machine-readable records (`results.jsonl`), Git conflict outputs,
  changed-range summaries, test outcomes and elapsed times under
  `bench/runs/coordination/<run-id>/`. Never save source content in Memro
  telemetry; benchmark worktrees and diffs remain local artifacts.
- Publish the command, pinned commit, versions, raw results, all failures,
  ties and losses. No pass claim is made from the real-model single run.

## The claim we want to be able to make

Parallel coding agents lose work in a shared folder and collide at merge time
in worktrees. **Any of the usual setups plus Memro lands more of the agents'
work, loses none, and passes knowledge from one agent to the next**, at a
stated cost in time. Memro sits under the tools people use to run agents
(herdr, tmux, cmux, Orca, T3 Code, Paradev); it is compared as "setup + Memro"
against "setup alone", not as a replacement for them.

## Setups (arms)

| Arm | Stands for |
|---|---|
| `shared` | agents side by side in one folder: herdr, tmux, cmux panes |
| `herdr` | the same, run in real herdr panes with its status and wake |
| `worktrees` | one worktree per agent, merged afterwards without resolving conflicts |
| `worktrees-land` | one worktree per agent; each agent rebases, resolves and fast-forwards its own work with git (the strongest worktree baseline) |
| `memro` | one folder with Memro hooks |
| `memro-worktrees-land` | worktrees with Memro hooks, landing through `memro land` |

Each comparison to a named tool is checked against that tool's documentation
before it is published; tools we can't run are described by the workflow
they use, not by name alone.

## Measures

- **Tasks landed**: hidden acceptance tests pass on `main` at the end.
- **Work lost**: tasks an agent finished that aren't on `main` (overwritten, stashed away, or left on a branch).
- **Merge conflicts** and **human steps** (an agent stopping to ask the user).
- **Wall time** and **cost**.
- Relay benchmark: **facts respected** by the next agent (`bench/relay`).

## Pass bars, to clear before anything is published

1. Landing (this amendment, ADR 0019 §8): `memro-worktrees-land` lands ≥ 90/100 on the launch task set, and more than `worktrees-land`.
2. Speed: `memro` median wall time ≤ 1.3× `shared`, with no task lost to an agent giving up.
3. Memory: on the relay traps, Memro respects the fact clearly more often than a notes file when the next agent is in a fresh clone or another tool (stage 2). Same-checkout parity with a notes file is reported as a tie.
4. Generality: the gaps in 1–3 hold on the v3 task set below, not only on the shop fixture.

## The v3 task set and runs

- Tasks cut from a real open-source repository's history, at three overlap levels (low, medium, high); real work overlaps less than the shop fixture, and the low level shows that honestly.
- Mixed tools: Claude Code with Codex and Gemini CLI, where only Memro shares state across tools.
- Two models: Haiku and one stronger model.
- 20 runs per arm and level, arms interleaved; results with 95% confidence intervals.
- One command reruns everything; raw `results.jsonl` and transcripts are published with the write-up.

## Order

1. Finish and write up the relay v2 and the hold-time runs (2026-11-18).
2. Land arms on the launch task set: bar 1.
3. Hold and wait defaults from the hold-time run: bar 2.
4. Relay stage 2: bar 3 (automatic capture first if agents don't call `remember`).
5. v3 task set, mixed tools, herdr arm: bar 4.
6. Publish: journal post, ADR and runbook, numbers and rerun command on memro.co, then a Show HN post led by the data, including where Memro is slower.

## Reproducible runs and isolated state

MEMRO_HOME redirects Memro credentials, local coordinator state, hook state,
status, plans, and logs. Both benchmark runners accept --state-dir and pass
that path as MEMRO_HOME to installed and launched hooks. Set MEMRO_API_KEY in
the environment when the isolated directory has no credentials file.

The registered five-replicate fake run uses fixed scripted seed IDs:

    python bench/coordination/worktrees_v3.py --runs 5 --seeds 101 202 303 404 505 --out bench/runs/coordination/worktrees-v3-five/results.jsonl

The paired local Claude Code and Codex run uses the model harness:

    python bench/coordination/run.py --agents pilot --arms worktrees-land,memro-worktrees-land --runs 1 --state-dir bench/runs/coordination/local-pair-state --out bench/runs/coordination/local-pair

This command requires both CLIs and their sign-ins. The fake agents do not
sample model output, so their seed IDs identify scripted replicates without
changing task content or branch order.
