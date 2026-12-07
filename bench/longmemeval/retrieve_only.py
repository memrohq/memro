"""Run LongMemEval retrieval without invoking a chat model.

Example (from WSL):
  MEMRO_API=http://127.0.0.1:18090 MEMRO_DATABASE_URL=... \
  LONGMEMEVAL_DATA=/path/to/longmemeval_s_cleaned.json \
  python3 retrieve_only.py --subset subset_100.json --out runs/retrieval-baseline/hits.jsonl
"""
import argparse
import json
import os
import pathlib
import statistics
import sys
import time
import types

# The historical harness imports fcntl only for its LLM cost-ledger lock.
# Retrieval-only runs do not touch that ledger, so let Windows run the same
# harness logic without adding a platform-specific lock implementation.
if os.name == "nt":
    sys.modules.setdefault("fcntl", types.SimpleNamespace(LOCK_EX=1, flock=lambda *_: None))

import run as harness
from memro import MemroClient

_original_load_data = harness.load_data


def load_data_utf8():
    source = os.environ.get("LONGMEMEVAL_DATA")
    if source:
        return json.loads(pathlib.Path(source).read_text(encoding="utf-8"))
    return _original_load_data()


harness.load_data = load_data_utf8

if os.name == "nt":
    import psycopg2

    def psql(sql):
        with psycopg2.connect(os.environ["MEMRO_DATABASE_URL"]) as connection:
            with connection.cursor() as cursor:
                cursor.execute(sql)
                if cursor.description:
                    return "\n".join(str(row[0]) for row in cursor.fetchall())
                return ""

    harness.psql = psql


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--subset", default="subset_100.json")
    parser.add_argument("--out", required=True)
    parser.add_argument("--summary-only", action="store_true",
                        help="Recompute the aggregate summary from an existing JSONL without API access")
    args = parser.parse_args()

    out_path = pathlib.Path(args.out)
    if args.summary_only:
        if not out_path.exists():
            raise SystemExit(f"result file not found: {out_path}")
        scored = [json.loads(line) for line in out_path.read_text(encoding="utf-8").splitlines()
                  if line.strip()]
        summary = summarize(scored)
        threshold = float(os.environ.get("SEARCH_MIN_SIMILARITY", "0"))
        if threshold > 0:
            summary["abstention_calibration"] = {
                "calibrated_threshold": None,
                "applied_threshold": threshold,
                "note": "This arm's results were already threshold-filtered. Use the unfiltered MMR arm's abstention curve for calibration.",
            }
        summary_path = out_path.with_suffix(".summary.json")
        summary_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(summary, indent=2), flush=True)
        return

    subset_path = pathlib.Path(args.subset)
    if not subset_path.exists():
        subset_path = harness.ROOT / args.subset
    qids = json.loads(subset_path.read_text(encoding="utf-8"))
    questions = {q["question_id"]: q for q in harness.load_data()}
    missing = [qid for qid in qids if qid not in questions]
    if missing:
        raise SystemExit(f"subset contains {len(missing)} IDs absent from the dataset")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    client = MemroClient(base_url=harness.API)
    completed = set()
    if out_path.exists():
        for line in out_path.read_text(encoding="utf-8").splitlines():
            try:
                completed.add(json.loads(line)["question_id"])
            except (ValueError, KeyError):
                continue

    with out_path.open("a", encoding="utf-8") as out:
        for index, qid in enumerate(qids, 1):
            if qid in completed:
                continue
            q = questions[qid]
            agent = harness.new_agent(client)
            started = time.time()
            try:
                hits, meta, _, timings = harness.retrieve(q, client, agent)
                retrieved = [meta.get(hit["memory_id"], {}).get("session", "") for hit in hits]
                answer_sessions = set(q["answer_session_ids"])
                answer_exchanges = harness.answer_texts(q)
                top_hits = hits[:10]
                top_sessions = set(meta.get(hit["memory_id"], {}).get("session", "") for hit in top_hits)
                top_exchanges = {hit.get("content", "") for hit in top_hits}
                context_exchanges = {item.get("content", "") for context in timings.get("contexts", [])
                                     for item in context.get("items", [])}
                row = {
                    "question_id": qid,
                    "question_type": q["question_type"],
                    "answer_session_ids": q["answer_session_ids"],
                    "retrieved_sessions": retrieved,
                    "top10_similarities": [float(hit["similarity"]) if hit.get("similarity") is not None else None for hit in top_hits],
                    "top10_sessions": [meta.get(hit["memory_id"], {}).get("session", "") for hit in top_hits],
                    "distinct_sessions_at_10": len(top_sessions),
                    "session_any_at_10": bool(answer_sessions and answer_sessions.intersection(top_sessions)),
                    "session_all_at_10": bool(answer_sessions and answer_sessions.issubset(top_sessions)),
                    "answer_exchange_count": len(answer_exchanges),
                    "answer_exchange_hits_at_10": len(answer_exchanges.intersection(top_exchanges)),
                    "answer_exchange_all_at_10": bool(answer_exchanges and answer_exchanges.issubset(top_exchanges)),
                    "answer_exchange_all_in_context": bool(answer_exchanges and answer_exchanges.issubset(context_exchanges)),
                    "context_exchange_hits": len(answer_exchanges.intersection(context_exchanges)),
                    "hit_count": len(hits),
                    "max_similarity": max((float(hit["similarity"]) for hit in top_hits if hit.get("similarity") is not None), default=None),
                    "latency_ms": timings["search_ms"],
                    "elapsed_s": round(time.time() - started, 2),
                }
                out.write(json.dumps(row) + "\n")
                out.flush()
                print(f"{index}/{len(qids)} {qid} {row['distinct_sessions_at_10']} distinct; {row['latency_ms']:.0f} ms", flush=True)
            finally:
                harness.drop_agent(agent)

    scored = [json.loads(line) for line in out_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    summary = summarize(scored)
    threshold = float(os.environ.get("SEARCH_MIN_SIMILARITY", "0"))
    if threshold > 0:
        summary["abstention_calibration"] = {
            "calibrated_threshold": None,
            "applied_threshold": threshold,
            "note": "This arm's results were already threshold-filtered. Use the unfiltered MMR arm's abstention curve for calibration.",
        }
    summary_path = out_path.with_suffix(".summary.json")
    summary_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=2), flush=True)


def summarize(rows):
    categories = {}
    for row in rows:
        categories.setdefault(row["question_type"], []).append(row)
    report = {"questions": len(rows), "categories": {}, "abstention_calibration": abstention_curve(rows)}
    for category, items in sorted(categories.items()):
        scored = [r for r in items if r["answer_session_ids"] and not r["question_id"].endswith("_abs")]
        report["categories"][category] = {
            "n": len(items),
            "scored": len(scored),
            "session_any_at_10": sum(r["session_any_at_10"] for r in scored),
            "session_all_at_10": sum(r["session_all_at_10"] for r in scored),
            "answer_exchange_all_at_10": sum(r["answer_exchange_all_at_10"] for r in scored),
            "answer_exchange_all_in_context": sum(r["answer_exchange_all_in_context"] for r in scored),
            "distinct_sessions_mean_at_10": round(statistics.mean(r["distinct_sessions_at_10"] for r in items), 2),
            "search_latency_ms_p50": round(statistics.median(r["latency_ms"] for r in items), 1),
            "search_latency_ms_p95": percentile([r["latency_ms"] for r in items], 0.95),
        }
    scored = [r for r in rows if r["answer_session_ids"] and not r["question_id"].endswith("_abs")]
    report["overall"] = {
        "scored": len(scored),
        "session_any_at_10": sum(r["session_any_at_10"] for r in scored),
        "session_all_at_10": sum(r["session_all_at_10"] for r in scored),
        "answer_exchange_all_at_10": sum(r["answer_exchange_all_at_10"] for r in scored),
        "answer_exchange_all_in_context": sum(r["answer_exchange_all_in_context"] for r in scored),
        "distinct_sessions_mean_at_10": round(statistics.mean(r["distinct_sessions_at_10"] for r in rows), 2),
        "search_latency_ms_p50": round(statistics.median(r["latency_ms"] for r in rows), 1),
        "search_latency_ms_p95": percentile([r["latency_ms"] for r in rows], 0.95),
    }
    return report


def abstention_curve(rows):
    """Threshold trade-offs on this subset; not independent validation."""
    points = []
    for step in range(0, 21):
        threshold = step / 20
        answerable = gold_survives = answerable_abstained = answerable_no_gold = 0
        unanswerable = unanswerable_with_results = 0
        for row in rows:
            scores = row.get("top10_similarities", [])
            sessions = row.get("top10_sessions", [])
            kept = {session for session, score in zip(sessions, scores)
                    if score is not None and score >= threshold}
            is_answerable = bool(row["answer_session_ids"]) and not row["question_id"].endswith("_abs")
            if is_answerable:
                answerable += 1
                relevant = bool(set(row["answer_session_ids"]).intersection(kept))
                gold_survives += int(relevant)
                answerable_abstained += int(not kept)
                answerable_no_gold += int(bool(kept) and not relevant)
            else:
                unanswerable += 1
                unanswerable_with_results += int(bool(kept))
        points.append({"threshold": round(threshold, 2), "answerable": answerable,
                       "gold_session_survives": gold_survives,
                       "answerable_gold_session_recall": round(gold_survives / max(1, answerable), 4),
                       "answerable_abstained": answerable_abstained,
                       "answerable_only_non_gold_results": answerable_no_gold,
                       "unanswerable": unanswerable,
                       "unanswerable_with_results": unanswerable_with_results})
    return {"label": "top-10 gold-session retention and results returned for unanswerable questions",
            "calibrated_threshold": None,
            "note": "No independent threshold chosen: this subset is small and thresholds are not validated for the production embedding model.",
            "curve": points}


def percentile(values, fraction):
    ordered = sorted(values)
    return round(ordered[min(len(ordered) - 1, int((len(ordered) - 1) * fraction))], 1)


if __name__ == "__main__":
    sys.exit(main())
