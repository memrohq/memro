# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Mem0 OSS raw-turn LongMemEval-500 retrieval, with resumable local artifacts.

Only local FastEmbed/Qdrant are used. ``infer=False`` keeps the provider LLM
unused. Rows contain IDs and hit flags, never question or memory text.
"""
import argparse
import json
import os
import pathlib
import statistics
import sys
import time

from retrieve_only import available_ram_gb, iter_dataset_questions
import run as harness


def read_done(path):
    if not path.exists():
        return set()
    done = set()
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            done.add(json.loads(line)["question_id"])
        except (ValueError, KeyError):
            continue
    return done


def open_memory(args):
    os.environ["MEM0_TELEMETRY"] = "false"
    os.environ["MEM0_DIR"] = str(args.index_dir / "mem0-home")
    from mem0 import Memory

    config = {
        "vector_store": {"provider": "qdrant", "config": {
            "collection_name": "longmemeval_raw_500", "path": str(args.index_dir / "qdrant"),
            "embedding_model_dims": 384}},
        "embedder": {"provider": "fastembed", "config": {
            "model": "sentence-transformers/all-MiniLM-L6-v2"}},
        "llm": {"provider": "openai", "config": {
            "model": "gpt-4o-mini", "api_key": "local-only-placeholder"}},
    }
    return Memory.from_config(config)


def stop_if_low(qid, floor):
    available = available_ram_gb()
    if available < floor:
        raise SystemExit(f"RAM GUARD STOP at {qid}: available {available:.2f} GB < {floor:.2f} GB")
    return available


def ingest(args, mem):
    done = read_done(args.index_progress)
    count = 0
    started = time.time()
    args.index_progress.parent.mkdir(parents=True, exist_ok=True)
    with args.index_progress.open("a", encoding="utf-8") as out:
        for q in iter_dataset_questions(args.data):
            qid = q["question_id"]
            count += 1
            if qid in done:
                continue
            stop_if_low(qid, args.memory_floor_gb)
            # If a prior process died in this question, clear its partial rows
            # before replaying, so Qdrant never accumulates duplicates.
            mem.delete_all(user_id=qid)
            memories = 0
            for sid, session in zip(q["haystack_session_ids"], q["haystack_sessions"]):
                for exchange in harness.rounds(session):
                    mem.add(exchange, user_id=qid, infer=False,
                            metadata={"session_id": sid, "question_id": qid})
                    memories += 1
            out.write(json.dumps({"question_id": qid, "raw_exchange_memories": memories}) + "\n")
            out.flush()
            done.add(qid)
            free = stop_if_low(qid, args.memory_floor_gb)
            if count % 50 == 0 or count == 500:
                print(f"Mem0 raw ingest {count}/500 questions; available RAM {free:.2f} GB; "
                      f"last question indexed {memories} exchanges", flush=True)
    print(f"Mem0 raw ingest complete: {len(done)}/500 question IDs in {time.time()-started:.1f}s", flush=True)


def retrieve(args, mem):
    done = read_done(args.results)
    count = 0
    started = time.time()
    latencies = []
    args.results.parent.mkdir(parents=True, exist_ok=True)
    with args.results.open("a", encoding="utf-8") as out:
        for q in iter_dataset_questions(args.data):
            qid = q["question_id"]
            count += 1
            if qid in done:
                continue
            stop_if_low(qid, args.memory_floor_gb)
            t0 = time.perf_counter()
            response = mem.search(q["question"][:500], filters={"user_id": qid}, limit=10)
            latency = round((time.perf_counter() - t0) * 1000, 1)
            # Some Mem0/Qdrant versions return more than `limit`; enforce the
            # declared top-10 boundary in the scorer itself.
            hits = (response.get("results") or [])[:10]
            ranked_sessions = []
            retrieved_texts = set()
            for hit in hits:
                metadata = hit.get("metadata") or {}
                sid = metadata.get("session_id")
                if sid:
                    ranked_sessions.append(str(sid))
                text = hit.get("memory", hit.get("text", ""))
                if text:
                    retrieved_texts.add(text)
            gold_sessions = set(q["answer_session_ids"])
            gold_exchanges = harness.answer_texts(q)
            any_gold = bool(gold_sessions & set(ranked_sessions))
            all_gold = bool(gold_sessions) and gold_sessions.issubset(set(ranked_sessions))
            direct_all = bool(gold_exchanges) and gold_exchanges.issubset(retrieved_texts)
            row = {
                "question_id": qid, "question_type": q["question_type"],
                "answer_session_ids": sorted(gold_sessions),
                "top10_sessions": ranked_sessions,
                "distinct_sessions_at_10": len(set(ranked_sessions)),
                "session_any_at_10": any_gold, "session_all_at_10": all_gold,
                "answer_exchange_hits_at_10": len(gold_exchanges & retrieved_texts),
                "answer_exchange_all_at_10": direct_all,
                "answer_exchange_all_in_context": direct_all,
                "hit_count": len(hits), "latency_ms": latency,
            }
            out.write(json.dumps(row, ensure_ascii=False) + "\n")
            out.flush()
            done.add(qid)
            latencies.append(latency)
            free = stop_if_low(qid, args.memory_floor_gb)
            if count % 50 == 0 or count == 500:
                print(f"Mem0 raw retrieval {count}/500 questions; available RAM {free:.2f} GB; "
                      f"latest search {latency:.0f} ms", flush=True)
    print(f"Mem0 raw retrieval complete: {len(done)}/500 question IDs in {time.time()-started:.1f}s", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--phase", choices=("ingest", "retrieve", "all"), default="all")
    parser.add_argument("--data", type=pathlib.Path, default=pathlib.Path(os.environ.get("LONGMEMEVAL_DATA", "")))
    parser.add_argument("--index-dir", type=pathlib.Path, required=True)
    parser.add_argument("--index-progress", type=pathlib.Path, required=True)
    parser.add_argument("--results", type=pathlib.Path, required=True)
    parser.add_argument("--memory-floor-gb", type=float, default=1.5)
    args = parser.parse_args()
    if not args.data.exists():
        raise SystemExit(f"dataset missing: {args.data}")
    mem = open_memory(args)
    try:
        if args.phase in ("ingest", "all"):
            ingest(args, mem)
        if args.phase in ("retrieve", "all"):
            retrieve(args, mem)
    finally:
        try:
            mem.vector_store.client.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
