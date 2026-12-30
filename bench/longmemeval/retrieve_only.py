# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Run LongMemEval retrieval without invoking a chat model.

Example (from WSL):
  MEMRO_API=http://127.0.0.1:18090 MEMRO_DATABASE_URL=... \
  LONGMEMEVAL_DATA=/path/to/longmemeval_s_cleaned.json \
  python3 retrieve_only.py --subset subset_100.json --out runs/retrieval-baseline/hits.jsonl
"""
import argparse
import ctypes
import ctypes.wintypes
import json
import os
import pathlib
import re
import statistics
import subprocess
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
    parser.add_argument("--all", action="store_true", help="Run every question in the dataset, including abstention questions")
    parser.add_argument("--out", required=True)
    parser.add_argument("--memory-floor-gb", type=float, default=1.5,
                        help="Stop before starting another question if system available RAM is below this value")
    parser.add_argument("--progress-every", type=int, default=50)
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

    qids = None
    if not args.all:
        subset_path = pathlib.Path(args.subset)
        if not subset_path.exists():
            subset_path = harness.ROOT / args.subset
        qids = set(json.loads(subset_path.read_text(encoding="utf-8")))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    client = MemroClient(base_url=harness.API)
    completed = set()
    if out_path.exists():
        for line in out_path.read_text(encoding="utf-8").splitlines():
            try:
                completed.add(json.loads(line)["question_id"])
            except (ValueError, KeyError):
                continue

    selected_seen = set()
    index = 0
    with out_path.open("a", encoding="utf-8") as out:
        dataset_path = pathlib.Path(os.environ.get("LONGMEMEVAL_DATA", harness.DATA))
        for q in iter_dataset_questions(dataset_path):
            qid = q["question_id"]
            if qids is not None and qid not in qids:
                continue
            selected_seen.add(qid)
            index += 1
            if qid in completed:
                continue
            available_gb = available_ram_gb()
            if available_gb < args.memory_floor_gb:
                raise SystemExit(f"RAM GUARD STOP before {qid}: available {available_gb:.2f} GB < {args.memory_floor_gb:.2f} GB")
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
                available_gb = available_ram_gb()
                if index % args.progress_every == 0 or index == 500:
                    print(f"{index}/500 questions complete; available RAM {available_gb:.2f} GB; latest search {row['latency_ms']:.0f} ms", flush=True)
                if available_gb < args.memory_floor_gb:
                    raise SystemExit(f"RAM GUARD STOP after {qid}: available {available_gb:.2f} GB < {args.memory_floor_gb:.2f} GB")
            finally:
                harness.drop_agent(agent)

    if qids is not None:
        missing = qids - selected_seen
        if missing:
            raise SystemExit(f"subset contains {len(missing)} IDs absent from the dataset")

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


def iter_dataset_questions(path):
    """Yield one top-level question at a time to avoid materializing 277 MB JSON."""
    decoder = json.JSONDecoder()
    with pathlib.Path(path).open("r", encoding="utf-8") as source:
        buffer = ""
        started = False
        eof = False
        while True:
            if not started:
                while "[" not in buffer:
                    chunk = source.read(1024 * 1024)
                    if not chunk:
                        raise ValueError("dataset JSON has no array start")
                    buffer += chunk
                buffer = buffer[buffer.index("[") + 1:]
                started = True
            buffer = buffer.lstrip()
            if buffer.startswith(","):
                buffer = buffer[1:]
                continue
            if buffer.startswith("]"):
                return
            try:
                item, end = decoder.raw_decode(buffer)
            except json.JSONDecodeError:
                if eof:
                    raise
                chunk = source.read(1024 * 1024)
                if not chunk:
                    eof = True
                buffer += chunk
                continue
            yield item
            buffer = buffer[end:]


def available_ram_gb():
    """Return system-available RAM (not process RSS), for the run safety guard."""
    if os.name == "nt":
        class MemoryStatus(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.wintypes.DWORD), ("dwMemoryLoad", ctypes.wintypes.DWORD),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
        status = MemoryStatus()
        status.dwLength = ctypes.sizeof(status)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            raise OSError("GlobalMemoryStatusEx failed")
        return status.ullAvailPhys / (1024 ** 3)
    if sys.platform == "darwin":
        # macOS has no SC_AVPHYS_PAGES; free, inactive and speculative pages are reclaimable.
        stats = subprocess.run(["vm_stat"], capture_output=True, text=True, check=True).stdout
        page_size = int(re.search(r"page size of (\d+) bytes", stats).group(1))
        pages = sum(int(re.search(rf"Pages {name}:\s+(\d+)", stats).group(1))
                    for name in ("free", "inactive", "speculative"))
        return pages * page_size / (1024 ** 3)
    pages = os.sysconf("SC_AVPHYS_PAGES")
    page_size = os.sysconf("SC_PAGE_SIZE")
    return pages * page_size / (1024 ** 3)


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
