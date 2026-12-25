# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Paired session-recall comparison for retrieval JSONL from different systems.

Memro rows use ``top10_sessions`` / ``answer_session_ids``; Mem0 and
MemPalace rows use ``ranked_session_ids`` or ``gold_session_ids``. The adapter
compares only the shared source-session metrics and does not conflate them
with answer-bearing-turn recall.
"""
import argparse
import json
import math
import statistics
from collections import defaultdict
from pathlib import Path


def load(path):
    return {row["question_id"]: row for row in
            (json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines())
            if row.get("question_id")}


def normalized(row, fallback_gold=None):
    gold = set(row.get("answer_session_ids", row.get("gold_session_ids", fallback_gold or [])))
    ranked = row.get("top10_sessions", row.get("ranked_session_ids", row.get("retrieved_sessions")))
    if ranked is None:
        ranked = [item.get("corpus_id", "") for item in
                  row.get("retrieval_results", {}).get("ranked_items", [])]
    top = set(ranked[:10])
    answerable = bool(gold) and not str(row.get("question_id", "")).endswith("_abs")
    direct = row.get("answer_exchange_all_at_10")
    context = row.get("answer_exchange_all_in_context", direct)
    return {"gold": gold, "top": top, "answerable": answerable,
            "any": bool(gold & top), "all": bool(gold) and gold <= top,
            "category": row.get("question_type", row.get("type", "unknown")),
            "direct": direct, "context": context,
            "has_results": bool(row.get("hit_count", row.get("retrieved_items", len(ranked)))),
            "latency_ms": row.get("latency_ms")}


def paired(base, arm, key):
    pairs = [(base[qid][key], arm[qid][key]) for qid in base.keys() & arm.keys()
             if base[qid]["answerable"] and arm[qid]["answerable"]
             and base[qid][key] is not None and arm[qid][key] is not None]
    left_only = sum(a and not b for a, b in pairs)
    right_only = sum(b and not a for a, b in pairs)
    n = left_only + right_only
    if n == 0:
        p = 1.0
    else:
        smaller = min(left_only, right_only)
        p = min(1.0, 2 * sum(math.comb(n, k) for k in range(smaller + 1)) / (2 ** n))
    return {"n": len(pairs), "base_only": left_only, "arm_only": right_only,
            "two_sided_exact_p": round(p, 6)}


def metrics(rows):
    scored = [r for r in rows.values() if r["answerable"]]
    latencies = [r["latency_ms"] for r in rows.values() if r["latency_ms"] is not None]
    unanswerable = [r for r in rows.values() if not r["answerable"]]
    return {"questions": len(rows), "answerable": len(scored), "unanswerable": len(unanswerable),
            "unanswerable_with_results": sum(r["has_results"] for r in unanswerable),
            "any_session_at_10": sum(r["any"] for r in scored),
            "all_sessions_at_10": sum(r["all"] for r in scored),
            "exact_answer_exchanges_direct": sum(bool(r["direct"]) for r in scored if r["direct"] is not None),
            "exact_answer_exchanges_context": sum(bool(r["context"]) for r in scored if r["context"] is not None),
            "distinct_sessions_mean_at_10": round(sum(len(r["top"]) for r in rows.values()) / max(1, len(rows)), 2),
            "latency_ms_p50": round(statistics.median(latencies), 1) if latencies else None,
            "latency_ms_p95": round(sorted(latencies)[min(len(latencies)-1, int((len(latencies)-1)*0.95))], 1) if latencies else None}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--memro", required=True)
    parser.add_argument("--other", required=True, help="system name=path")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    name, path = args.other.split("=", 1)
    raw_base, raw_other = load(args.memro), load(path)
    base = {key: normalized(value) for key, value in raw_base.items()}
    other = {key: normalized(value, base[key]["gold"] if key in base else [])
             for key, value in raw_other.items()}
    matched = base.keys() & other.keys()
    report = {"memro": metrics(base), name: metrics(other),
              "matched_questions": len(matched),
              "paired_mcnemar": {metric: paired(base, other, metric) for metric in ("any", "all", "direct", "context")},
              "categories": {}}
    by_category = defaultdict(list)
    for qid in matched:
        by_category[base[qid]["category"]].append(qid)
    for category, qids in sorted(by_category.items()):
        base_cat = {qid: base[qid] for qid in qids}
        other_cat = {qid: other[qid] for qid in qids}
        report["categories"][category] = {
            "memro": metrics(base_cat), name: metrics(other_cat),
            "paired_mcnemar": {metric: paired(base_cat, other_cat, metric) for metric in ("any", "all", "direct", "context")}}
    Path(args.out).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
