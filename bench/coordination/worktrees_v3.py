# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Deterministic fake-agent benchmark for parallel worktrees.

The fake agents make four registered changes in one worktree each. In the
Memro arm they obey the plan-overlap instruction before editing and select
separate functions. In the control arm they edit the same function and only
re-scope after Git stops their rebase. This measures the value of earlier
coordination under an explicit agent-response rule; it is not model evidence.
"""

import argparse
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path


AGENTS = 4
LEVELS = ("low", "medium", "high")


def git(cwd, *args, check=True):
    return subprocess.run(
        ["git", "-c", "user.name=bench-agent", "-c", "user.email=bench@example.test", *args],
        cwd=cwd, check=check, capture_output=True, text=True,
    )


def source(shared="base", values=None):
    values = values or ["base"] * AGENTS
    return "\n".join([
        "package tasks",
        "",
        f'func Shared() string {{ return "{shared}" }}',
        "",
        *[line for i in range(AGENTS) for line in (f'func Agent{i}() string {{ return "{values[i]}" }}', "")],
        "",
    ])


def run_arm(level, arm, run_number, seed):
    root = Path(tempfile.mkdtemp(prefix=f"memro-wt-v3-{level}-{arm}-{seed}-"))
    repo = root / "repo"
    repo.mkdir()
    started = time.perf_counter()
    git(repo, "init", "-q", "-b", "main")
    (repo / "src").mkdir()
    (repo / "src" / "tasks.go").write_text(source(), encoding="utf-8")
    git(repo, "add", "-A")
    git(repo, "commit", "-qm", "base")
    worktrees = []
    for number in range(AGENTS):
        checkout = root / f"agent-{number}"
        git(repo, "worktree", "add", "-q", "-b", f"agent-{number}", str(checkout))
        worktrees.append(checkout)

    def overlaps(number):
        return (level == "high" or (level == "medium" and number < 2))

    for number, checkout in enumerate(worktrees):
        lines = source().splitlines()
        if overlaps(number) and arm == "control":
            lines[2] = f'func Shared() string {{ return "agent-{number}" }}'
        else:
            # The fake agent obeys its plan-overlap notice before the first edit.
            lines[4 + number * 2] = f'func Agent{number}() string {{ return "agent-{number}" }}'
        text = "\n".join(lines) + "\n"
        (checkout / "src" / "tasks.go").write_text(text, encoding="utf-8")
        git(checkout, "add", "src/tasks.go")
        git(checkout, "commit", "-qm", f"agent {number} task")

    merge_conflicts = 0
    wasted_edits = 0
    for number, checkout in enumerate(worktrees):
        rebased = git(checkout, "rebase", "main", check=False)
        if rebased.returncode:
            conflicts = git(checkout, "diff", "--name-only", "--diff-filter=U").stdout.splitlines()
            merge_conflicts += len(conflicts)
            git(checkout, "rebase", "--abort", check=False)
            # Resolve the scripted task by retaining the first shared change
            # and moving this agent's implementation into its own function.
            git(checkout, "reset", "--hard", "main")
            current = (checkout / "src" / "tasks.go").read_text(encoding="utf-8")
            lines = current.splitlines()
            lines[2] = 'func Shared() string { return "agent-0" }'
            lines[4 + number * 2] = f'func Agent{number}() string {{ return "agent-{number}" }}'
            (checkout / "src" / "tasks.go").write_text("\n".join(lines) + "\n", encoding="utf-8")
            git(checkout, "add", "src/tasks.go")
            git(checkout, "commit", "-qm", f"agent {number} re-scoped task")
            git(checkout, "rebase", "main")
            wasted_edits += 1
        git(repo, "merge", "--ff-only", f"agent-{number}")

    final = (repo / "src" / "tasks.go").read_text(encoding="utf-8")
    tasks_landed = sum(f'"agent-{i}"' in final for i in range(AGENTS))
    result = {
        "run": run_number,
        "seed": seed,
        "agents": AGENTS,
        "level": level,
        "arm": arm,
        "merge_conflicts": merge_conflicts,
        "wasted_edits": wasted_edits,
        "tasks_landed": tasks_landed,
        "all_merged_seconds": round(time.perf_counter() - started, 3),
    }
    def remove_readonly(function, filename, error):
        Path(filename).chmod(stat.S_IWRITE)
        function(filename)

    # onexc is Python 3.12+; onerror passes the same first two arguments.
    if sys.version_info >= (3, 12):
        shutil.rmtree(root, onexc=remove_readonly)
    else:
        shutil.rmtree(root, onerror=remove_readonly)
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--seeds", type=int, nargs="+", default=[101, 202, 303, 404, 505])
    parser.add_argument("--out", type=Path)
    parser.add_argument("--state-dir", type=Path, help="set MEMRO_HOME for isolated local Memro state")
    args = parser.parse_args()
    if args.state_dir:
        state_dir = args.state_dir.resolve()
        state_dir.mkdir(parents=True, exist_ok=True)
        os.environ["MEMRO_HOME"] = str(state_dir)
    seeds = args.seeds[:args.runs]
    if len(seeds) < args.runs:
        parser.error("provide at least --runs seed values with --seeds")
    rows = []
    for run_number, seed in enumerate(seeds, start=1):
        for level in LEVELS:
            for arm in ("control", "memro"):
                row = run_arm(level, arm, run_number, seed)
                rows.append(row)
                print(json.dumps(row), flush=True)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    print("arm level runs conflicts wasted tasks-landed median-seconds")
    for arm in ("control", "memro"):
        for level in LEVELS:
            group = [row for row in rows if row["arm"] == arm and row["level"] == level]
            times = sorted(row["all_merged_seconds"] for row in group)
            import statistics
            median = statistics.median(times)
            spread = f"{min(times):.3f}-{max(times):.3f}"
            print(f"{arm} {level} {len(group)} {sum(r['merge_conflicts'] for r in group)} "
                  f"{sum(r['wasted_edits'] for r in group)} "
                  f"{sum(r['tasks_landed'] for r in group)}/{AGENTS * len(group)} {median:.3f} [{spread}]")


if __name__ == "__main__":
    main()
