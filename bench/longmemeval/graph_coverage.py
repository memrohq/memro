# Copyright 2027 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Audit the saved A-H graph experiment. No API calls, model or database."""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2] / "docs/benchmarks/results/longmemeval/ablation-100"


def read(path):
    rows = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        qid = row["question_id"]
        if qid in rows:
            raise ValueError(f"Duplicate question in {path}")
        rows[qid] = row
    return rows


def load(arm):
    folder = ROOT / ("ablation-arm-" + arm)
    queries = read(folder / "hyp.jsonl")
    labels = read(folder / "eval-gpt-4o-mini.jsonl")
    if not queries or queries.keys() != labels.keys():
        raise ValueError(f"Unpaired labels in {folder}")
    result = {}
    for key, q in queries.items():
        gold = frozenset(q["answer_session_ids"])
        if not gold or type(labels[key]["label"]) is not bool:
            raise ValueError(f"Missing reference or label in {folder}")
        sessions = q["retrieved_sessions"]
        diag = q.get("graph_diag") or {}
        result[key] = dict(gold=gold, correct=labels[key]["label"],
                           any5=bool(gold.intersection(sessions[:5])),
                           all5=gold.issubset(sessions[:5]), all15=gold.issubset(sessions[:15]),
                           added=bool(diag.get("nodes_added")), truncated=bool(diag.get("truncated")))
    return result


def compare(base, arm):
    if base.keys() != arm.keys() or any(base[k]["gold"] != arm[k]["gold"] for k in base):
        raise ValueError("Question IDs or gold sessions differ across arms")
    totals = {m: sum(row[m] for row in arm.values())
              for m in ("correct", "any5", "all5", "all15", "added", "truncated")}
    totals["lost15"] = sum(base[k]["all15"] and not arm[k]["all15"] for k in base)
    totals["gained15"] = sum(not base[k]["all15"] and arm[k]["all15"] for k in base)
    totals["wrong_with_all15"] = sum(r["all15"] and not r["correct"] for r in arm.values())
    return totals


if __name__ == "__main__":
    baseline = load("a")
    for label in "abcdefgh":
        current = load(label)
        # Include the abstentions to reproduce the historical report, then
        # separate them so an unanswerable question cannot inflate coverage.
        for subset in ("all", "answerable"):
            ids = [k for k in baseline if subset == "all" or not k.endswith("_abs")]
            if subset == "all":
                metrics = compare(baseline, current)
            else:
                metrics = compare({k: baseline[k] for k in ids}, {k: current[k] for k in ids})
            print(json.dumps(dict(arm=label.upper(), subset=subset, n=len(ids), **metrics)))
