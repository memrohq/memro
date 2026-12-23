# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Paired LongMemEval retrieval-arm comparison, without question content."""
import argparse
import json
import pathlib


def read_rows(path):
    return {row["question_id"]: row for line in pathlib.Path(path).read_text(encoding="utf-8").splitlines()
            if line.strip() and (row := json.loads(line))}


def exact_mcnemar(base, arm, metric):
    return paired_metrics(base, arm, metric, metric)


def paired_metrics(base, arm, base_metric, arm_metric):
    keys = base.keys() & arm.keys()
    rows = [key for key in keys if base[key]["answer_session_ids"] and not key.endswith("_abs")]
    b = sum(bool(base[key][base_metric]) and not bool(arm[key][arm_metric]) for key in rows)
    c = sum(not bool(base[key][base_metric]) and bool(arm[key][arm_metric]) for key in rows)
    discordant = b + c
    if discordant == 0:
        p = 1.0
    else:
        tail = sum(__import__("math").comb(discordant, i) for i in range(min(b, c) + 1))
        p = min(1.0, 2 * tail / (2 ** discordant))
    return {"n": len(rows), "base_only": b, "arm_only": c, "two_sided_exact_p": round(p, 6)}


def paired_rows(rows, left_metric, right_metric):
    scored = [row for key, row in rows.items() if row["answer_session_ids"] and not key.endswith("_abs")]
    left_only = sum(bool(row[left_metric]) and not bool(row[right_metric]) for row in scored)
    right_only = sum(not bool(row[left_metric]) and bool(row[right_metric]) for row in scored)
    discordant = left_only + right_only
    if not discordant:
        p = 1.0
    else:
        tail = sum(__import__("math").comb(discordant, i) for i in range(min(left_only, right_only) + 1))
        p = min(1.0, 2 * tail / (2 ** discordant))
    return {"n": len(scored), "left_only": left_only, "right_only": right_only,
            "two_sided_exact_p": round(p, 6)}


def summarize(rows, metric):
    scored = [r for key, r in rows.items() if r["answer_session_ids"] and not key.endswith("_abs")]
    hits = sum(bool(row[metric]) for row in scored)
    return {"hits": hits, "n": len(scored), "rate": round(hits / max(1, len(scored)), 4)}


def compare(base_path, arm_paths):
    base = read_rows(base_path)
    output = {"base": str(base_path), "arms": {}}
    for name, path in arm_paths.items():
        arm = read_rows(path)
        categories = sorted({r["question_type"] for r in arm.values()})
        output["arms"][name] = {
            "rows": len(arm),
            "session_any_at_10": summarize(arm, "session_any_at_10"),
            "session_all_at_10": summarize(arm, "session_all_at_10"),
            "answer_exchange_all_at_10": summarize(arm, "answer_exchange_all_at_10"),
            "distinct_sessions_mean_at_10": round(sum(r["distinct_sessions_at_10"] for r in arm.values()) / max(1, len(arm)), 3),
            "paired_mcnemar": {
                "session_any_at_10": exact_mcnemar(base, arm, "session_any_at_10"),
                "session_all_at_10": exact_mcnemar(base, arm, "session_all_at_10"),
                "answer_exchange_all_at_10": exact_mcnemar(base, arm, "answer_exchange_all_at_10"),
            },
            "categories": {},
        }
        if arm and all("answer_exchange_all_in_context" in row for row in arm.values()):
            output["arms"][name]["answer_exchange_all_in_context"] = summarize(arm, "answer_exchange_all_in_context")
            output["arms"][name]["paired_direct_vs_context"] = paired_rows(
                arm, "answer_exchange_all_at_10", "answer_exchange_all_in_context")
            output["arms"][name]["paired_context_vs_base_direct"] = paired_metrics(
                base, arm, "answer_exchange_all_at_10", "answer_exchange_all_in_context")
        for category in categories:
            subset = {key: row for key, row in arm.items() if row["question_type"] == category}
            output["arms"][name]["categories"][category] = {
                "session_any_at_10": summarize(subset, "session_any_at_10"),
                "session_all_at_10": summarize(subset, "session_all_at_10"),
                "answer_exchange_all_at_10": summarize(subset, "answer_exchange_all_at_10"),
                "paired_mcnemar": {
                    metric: exact_mcnemar(
                        {key: row for key, row in base.items() if row["question_type"] == category},
                        subset, metric)
                    for metric in ("session_any_at_10", "session_all_at_10", "answer_exchange_all_at_10")
                },
            }
            if subset and all("answer_exchange_all_in_context" in row for row in subset.values()):
                output["arms"][name]["categories"][category]["answer_exchange_all_in_context"] = summarize(subset, "answer_exchange_all_in_context")
                base_category = {key: row for key, row in base.items() if row["question_type"] == category}
                output["arms"][name]["categories"][category]["paired_context_vs_base_direct"] = paired_metrics(
                    base_category, subset, "answer_exchange_all_at_10", "answer_exchange_all_in_context")
    return output


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--arm", action="append", required=True, help="name=path (repeatable)")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    arms = dict(value.split("=", 1) for value in args.arm)
    output = compare(args.base, arms)
    pathlib.Path(args.out).write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
