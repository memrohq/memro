# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""LongMemEval_S on Memro: ingest each question's chat history into a fresh
agent, retrieve with Memro's hybrid search, and answer with an LLM.

    python run.py --pilot            # 2 questions per type (12)
    python run.py --subset           # 100-question stratified subset
    python run.py --all              # all 500 (resumes; finished ids are skipped)

Writes runs/<name>/hyp.jsonl. Grade with judge.py, summarise with report.py.
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import json
import re
import os
import pathlib
import subprocess
import sys
import threading
import time
import uuid

from common import (BENCH, CHAT_BASE_URL, OPENAI_URL, ROOT, RUNS, BudgetExceeded, RunTracker, chat, claude_cli, estimate,
                    set_run_tracker)

sdk_path = os.environ.get("MEMRO_SDK")
if not sdk_path:
    for candidate in [
        BENCH.parent / "memro" / "sdk" / "python" / "src",
        BENCH.parent / "sdk" / "python" / "src",
        ROOT.parent.parent / "sdk" / "python" / "src",
    ]:
        if candidate.exists():
            sdk_path = str(candidate)
            break
if sdk_path:
    sys.path.insert(0, sdk_path)
from memro import Agent, MemroClient  # noqa: E402
from memro.crypto import generate_keypair  # noqa: E402

DATA = BENCH / "data" / "longmemeval_s_cleaned.json"
API = os.environ.get("MEMRO_API", "http://127.0.0.1:18090")
DB_CONTAINER = os.environ.get("MEMRO_DB_CONTAINER", "memro-bench-db")
TOP_K = int(os.environ.get("TOP_K", "15"))
PER_ITEM_CHARS = int(os.environ.get("PER_ITEM_CHARS", "4000"))   # each retrieved memory, as shown to the answering model
MAX_MEMORY_CHARS = 9500  # Memro accepts up to 10,000 characters per memory
ANSWER_MODEL = os.environ.get("ANSWER_MODEL", "gpt-4o-mini")
# Experiment switches for session-diverse retrieval (the server's
# max_per_session cap). PER_SESSION_SCOPE "aggregate" applies it only to
# questions that ask to count, total or list things across conversations.
PER_SESSION = int(os.environ.get("PER_SESSION", "0"))
PER_SESSION_SCOPE = os.environ.get("PER_SESSION_SCOPE", "all")
AGGREGATE = re.compile(r"\b(how many|how much|in total|total|altogether|combined|sum of|number of|list|"
                       r"all the|each of|every|both)\b", re.I)
# Comparison arms: "none" answers with no memory, "rag" is plain semantic top-k
# (no keyword fusion, session expansion or conflict handling), "full" puts the
# whole chat history in the prompt (no Memro); unset is Memro.
BASELINE = os.environ.get("BASELINE", "")
# Pack the prompt context into ~N tokens, best-ranked first, without superseded
# or duplicate memories: the same rule as MCP recall's token_budget. 0 = off.
TOKEN_BUDGET = int(os.environ.get("TOKEN_BUDGET", "0"))
SEARCH_MODE = "semantic" if BASELINE == "rag" else "hybrid"
# Drop memories search marks superseded instead of showing them demoted and labelled.
HIDE_SUPERSEDED = os.environ.get("HIDE_SUPERSEDED", "false").lower() == "true"
# answer() adds every exchange from the top N retrieved sessions
SESSION_EXPANSION = 0 if BASELINE == "rag" else int(os.environ.get("SESSION_EXPANSION", "3"))
NS_SESSION = uuid.UUID("6f1c2a8e-5b8f-4c4e-9d55-0a4f7d1c3b21")
# What each session writes: "raw" one memory per exchange, word for word (as
# every run before 2026-11-22); "facts" what EXTRACT_MODEL pulls out of the
# session, one memory per fact; "facts+raw" both.
WRITE_MODE = os.environ.get("WRITE_MODE", "raw")
assert WRITE_MODE in ("raw", "facts", "facts+raw"), WRITE_MODE
EXTRACT_MODEL = os.environ.get("EXTRACT_MODEL", "gpt-4o-mini")
# Shared by the facts arms, so both store the same facts.
FACTS_CACHE = RUNS / "_facts" / EXTRACT_MODEL
EXTRACT_RULES = """You will be given one chat session between a user and an AI assistant. Write down everything from it that could matter in a later conversation: facts about the user (events, plans, possessions, preferences, people, numbers, dates, and changes to anything they said before) and specific things the assistant said or recommended.
One fact per line. Make each fact self-contained (say who or what, never just "he" or "it"), keep exact names, numbers and amounts, and turn relative dates ("last week") into dates using the session date. No commentary or headings. If nothing is worth keeping, write NONE."""
EXTRACT_SESSION = "Session held on {date}:\n{text}"
EXTRACT = EXTRACT_RULES + "\n\n" + EXTRACT_SESSION


def parse_date(s):
    """'2023/05/20 (Sat) 02:21' -> datetime."""
    return dt.datetime.strptime(s.split(" (")[0] + " " + s.split(") ")[1], "%Y/%m/%d %H:%M")


def rounds(session):
    """One memory per exchange: a user turn and the assistant reply after it."""
    out, i = [], 0
    while i < len(session):
        t = session[i]
        if t["role"] == "user":
            text = "User: " + t["content"]
            if i + 1 < len(session) and session[i + 1]["role"] == "assistant":
                text += "\nAssistant: " + session[i + 1]["content"]
                i += 1
        else:
            text = "Assistant: " + t["content"]
        out.append(text)
        i += 1
    pieces = []
    for text in out:
        for start in range(0, len(text), MAX_MEMORY_CHARS):
            pieces.append(text[start:start + MAX_MEMORY_CHARS])
    return pieces


def answer_texts(q):
    """Exchange texts holding an answer turn, split exactly like run.rounds."""
    out = set()
    for session in q["haystack_sessions"]:
        i = 0
        while i < len(session):
            t = session[i]
            has = bool(t.get("has_answer"))
            if t["role"] == "user":
                text = "User: " + t["content"]
                if i + 1 < len(session) and session[i + 1]["role"] == "assistant":
                    text += "\nAssistant: " + session[i + 1]["content"]
                    has = has or bool(session[i + 1].get("has_answer"))
                    i += 1
            else:
                text = "Assistant: " + t["content"]
            if has:
                for start in range(0, len(text), MAX_MEMORY_CHARS):
                    out.add(text[start:start + MAX_MEMORY_CHARS])
            i += 1
    return out


def psql(sql):
    db_url = os.environ.get("MEMRO_DATABASE_URL")
    if db_url:
        out = subprocess.run(["psql", db_url, "-tAc", sql], capture_output=True, text=True, check=True)
        return out.stdout.strip()
    out = subprocess.run(["docker", "exec", DB_CONTAINER, "psql", "-U", "memro", "-d", "memro", "-tAc", sql],
                         capture_output=True, text=True, check=True)
    return out.stdout.strip()


def load_data():
    if os.environ.get("LONGMEMEVAL_DATA"):
        p = pathlib.Path(os.environ["LONGMEMEVAL_DATA"])
        if p.exists():
            return json.loads(p.read_text())
    candidates = [
        BENCH / "data" / "longmemeval_s_cleaned.json",
        ROOT / "data" / "longmemeval_s_cleaned.json",
        BENCH / "data" / "subset_100.json",
        ROOT / "data" / "subset_100.json",
        BENCH / "data" / "subset_100.json.gz",
        ROOT / "data" / "subset_100.json.gz",
        pathlib.Path.home() / "Documents/work/memro/memro-benchmark/data/longmemeval_s_cleaned.json",
        pathlib.Path.home() / "Documents/work/memro/memro-benchmark/data/subset_100.json",
    ]
    for p in candidates:
        if p.exists():
            if str(p).endswith(".gz"):
                import gzip
                with gzip.open(p, "rt") as f:
                    return json.load(f)
            return json.loads(p.read_text())
    raise FileNotFoundError(f"Could not find dataset in any of: {[str(p) for p in candidates]}")


def pending_embeddings(agent_id):
    return int(psql("SELECT count(*) FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id "
                    f"WHERE m.agent_id = '{agent_id}' AND e.memory_id IS NULL"))


def new_agent(client):
    """A fresh agent for one question. Registered straight in the benchmark
    database: the API allows 20 new agents an hour per address, and this run
    needs 500. Requests are still signed with the agent's own key."""
    pub, priv = generate_keypair()
    psql(f"INSERT INTO agent_identities (id, tenant_id) VALUES ('{pub}', '00000000-0000-0000-0000-000000000000')")
    return Agent(agent_id=pub, private_key=priv, client=client)


def drop_agent(agent):
    psql(f"DELETE FROM agent_identities WHERE id = '{agent.agent_id}'")  # cascades to its memories


def get_server_commit():
    c = os.environ.get("MEMRO_COMMIT")
    if c:
        return c
    for path in [BENCH.parent / "memro", BENCH.parent, pathlib.Path.cwd()]:
        try:
            r = subprocess.run(["git", "rev-parse", "HEAD"], cwd=path, capture_output=True, text=True)
            if r.returncode == 0 and r.stdout.strip():
                return r.stdout.strip()
        except Exception:
            pass
    return "unknown"


def get_engine_options():
    return {
        "top_k": TOP_K,
        "baseline": BASELINE or "memro",
        "hide_superseded": HIDE_SUPERSEDED,
        "mode": SEARCH_MODE,
        "answer_model": ANSWER_MODEL,
        **({"chat_base_url": CHAT_BASE_URL} if CHAT_BASE_URL != OPENAI_URL else {}),
        "session_expansion": SESSION_EXPANSION,
        "per_session": PER_SESSION, "per_session_scope": PER_SESSION_SCOPE,
        "format": os.environ.get("RECALL_FORMAT", "standard"),
        "write_time_supersession": os.environ.get("MEMRO_WRITE_TIME_SUPERSESSION", "false"),
        "per_item_chars": PER_ITEM_CHARS,
        "token_budget": TOKEN_BUDGET,
        "resolve_conflicts": BASELINE != "rag" and os.environ.get("RESOLVE_CONFLICTS", "true").lower() == "true",
        "order": os.environ.get("SEARCH_ORDER", "score"),
        # Set by whoever started the server (bench/cf/eval_embeddings.py does).
        "embedding_model": os.environ.get("BENCH_EMBEDDING_MODEL", "text-embedding-3-small"),
        "write_mode": WRITE_MODE,
        **({"extract_model": EXTRACT_MODEL} if WRITE_MODE != "raw" else {}),
    }


ANSWER_PROMPT = """You are a helpful assistant with a long-term memory of past chat sessions with the user.
Below are excerpts retrieved from that memory, each with the date of its session and its time relative to the current date. The current date is {now}.

{context}

Answer the user's question using the excerpts. Follow these rules carefully:
1. Personalization: If the user is asking for recommendations, advice, or suggestions, actively check the excerpts for the user's personal tastes, equipment, ingredients, preferences, or past experiences, and tailor your answer directly to them. Never claim you lack details if their personal context appears in the excerpts.
2. Temporal Reasoning: Pay close attention to dates and relative days. When calculating elapsed days between two dates (Date 1 and Date 2), calculate step-by-step: (days remaining in Month 1) + (days in Month 2). For example, between Jan 2 and Feb 1: January has 31 days, so 31 - 2 = 29 days in January, plus 1 day in February = 30 days.
3. Multi-Session Synthesis: When asked to count ('how many'), list, or aggregate events or items across sessions, inspect all excerpts and count each distinct event or item mentioned. Check dates carefully.
4. Knowledge Updates: If the question asks what was true initially vs what is true now, or if a count, role, status, preference, or fact changed over time, use the chronological session dates to distinguish the initial state from the newest updated state.
5. If the excerpts do not contain the needed information, say that you don't know.

Think briefly, step by step, especially about dates, user context, and which information is most recent, then end with a line "Answer: <your answer>".

Question: {question}"""


def format_session_header(session_date_str, now_str):
    try:
        s_dt = parse_date(session_date_str)
        n_dt = parse_date(now_str)
        delta_days = (n_dt.date() - s_dt.date()).days
        if delta_days == 0:
            rel = "same day as current date"
        elif delta_days == 1:
            rel = "1 day before current date"
        elif delta_days > 1:
            rel = f"{delta_days} days before current date"
        elif delta_days == -1:
            rel = "1 day after current date"
        else:
            rel = f"{-delta_days} days after current date"
        return f"[Session date: {session_date_str} ({rel})]"
    except Exception:
        return f"[Session date: {session_date_str}]"


def context_ids(hits, meta, session_memories):
    """Memory ids shown to the answering model, in prompt order: the hits plus
    every exchange from the top SESSION_EXPANSION sessions, sorted by date."""
    hit_ids = [h["memory_id"] for h in hits]

    # Identify the top unique sessions from hits
    top_sessions = []
    for h in hits:
        sid = meta[h["memory_id"]]["session"]
        if sid not in top_sessions:
            top_sessions.append(sid)
        if len(top_sessions) >= SESSION_EXPANSION:
            break

    # Add sibling rounds for those sessions
    expanded_ids = list(hit_ids)
    for sid in top_sessions:
        for mid in session_memories.get(sid, []):
            if mid not in expanded_ids:
                expanded_ids.append(mid)
    if TOKEN_BUDGET:
        expanded_ids = fit_budget(expanded_ids, meta, {h["memory_id"] for h in hits if h.get("is_superseded")})
    return sorted(expanded_ids, key=lambda mid: meta[mid]["date"])


def fit_budget(ids, meta, superseded):
    """ids in priority order -> those whose estimated tokens fit TOKEN_BUDGET,
    skipping superseded and duplicate memories (mirrors mcp server _fit_budget)."""
    out, seen, used = [], set(), 0
    for mid in ids:
        key = " ".join(meta[mid]["content"].lower().split())
        if mid in superseded or key in seen:
            continue
        # shortcut: ~4 chars per token, +20 for the session header; rows record the real prompt_tokens.
        cost = len(meta[mid]["content"][:PER_ITEM_CHARS]) // 4 + 20
        if used + cost > TOKEN_BUDGET:
            continue
        seen.add(key)
        out.append(mid)
        used += cost
    return out


def build_prompt(q, ids, meta, superseded_ids=None):
    if superseded_ids is None:
        superseded_ids = set()
    ctx = []
    for mid in ids:
        m = meta[mid]
        header = format_session_header(m["date"], q["question_date"])
        if mid in superseded_ids:
            header += " [SUPERSEDED by newer update]"
        ctx.append(f"{header}\n{m['content'][:PER_ITEM_CHARS]}")
    return ANSWER_PROMPT.format(now=q["question_date"], context="\n\n---\n\n".join(ctx) or "(nothing found)",
                                question=q["question"])


def ask(prompt, model=ANSWER_MODEL, usage=None):
    if model.startswith("claude-"):
        # ANSWER_MODEL=claude-haiku etc.: the Claude plan. Scores need their own raw control,
        # and there is no 400-token or temperature cap as there is on gpt-4o-mini.
        return claude_cli(model.removeprefix("claude-"), "Answer the user's question.", prompt, usage)
    return chat(model, [{"role": "user", "content": prompt}], 400, estimate(model, len(prompt), 400), usage)


def session_facts(q, sid, date, session):
    """EXTRACT_MODEL's facts from one session, cached on disk across runs."""
    f = FACTS_CACHE / re.sub(r'[^A-Za-z0-9_.-]', '_', q["question_id"]) / f"{re.sub(r'[^A-Za-z0-9_.-]', '_', sid)}.json"
    if f.exists():
        return json.loads(f.read_text())
    text = "\n".join(f"{t['role'].capitalize()}: {t['content']}" for t in session)
    prompt = EXTRACT.format(date=date, text=text)
    if EXTRACT_MODEL.startswith("claude-"):
        out = claude_cli(EXTRACT_MODEL.removeprefix("claude-"), EXTRACT_RULES, EXTRACT_SESSION.format(date=date, text=text))
    else:
        out = chat(EXTRACT_MODEL, [{"role": "user", "content": prompt}], 2000, estimate(EXTRACT_MODEL, len(text), 2000))
    facts = [re.sub(r"^\s*(?:[-*•]|\d+[.)])\s*", "", l).strip() for l in out.splitlines()]
    facts = [x[:MAX_MEMORY_CHARS] for x in facts if x and x.upper() != "NONE"]
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(facts))
    return facts


def writes(q, sid, date, session):
    """The texts this session stores, per WRITE_MODE."""
    return ((session_facts(q, sid, date, session) if WRITE_MODE != "raw" else [])
            + (rounds(session) if WRITE_MODE != "facts" else []))


def answer(q, hits, meta, session_memories, usage=None):
    superseded_ids = {h["memory_id"] for h in hits if h.get("is_superseded")}
    return ask(build_prompt(q, context_ids(hits, meta, session_memories), meta, superseded_ids=superseded_ids),
               usage=usage)


def retrieve(q, client, agent):
    """Ingest q's haystack into agent, wait for embeddings, and search.
    Returns (hits, meta, session_memories, timings)."""
    t0 = time.time()
    meta = {}
    session_memories = {}
    pending_writes = []
    for sid, date, session in zip(q["haystack_session_ids"], q["haystack_dates"], q["haystack_sessions"]):
        when = parse_date(date)
        session_memories[sid] = []
        sess_uuid = str(uuid.uuid5(NS_SESSION, f"{q['question_id']}:{sid}"))
        for text in writes(q, sid, date, session):
            pending_writes.append((sid, date, text, sess_uuid, when.strftime("%Y-%m-%dT%H:%M:%SZ")))

    # Batch API writes preserve each row's date/session metadata and avoid one
    # network round trip per exchange. The indexer still embeds every memory,
    # and the benchmark waits for all of them before measuring search.
    for start in range(0, len(pending_writes), 500):
        batch = pending_writes[start:start + 500]
        response = client.create_memories_batch(agent.agent_id, agent._private_key, [
            {"content": text, "memory_type": "episodic", "event_date": event_date,
             "session_id": sess_uuid}
            for _, _, text, sess_uuid, event_date in batch
        ])
        memories = response.get("memories", [])
        if len(memories) != len(batch):
            raise RuntimeError(f"batch write returned {len(memories)} memories for {len(batch)} inputs")
        for (sid, date, text, _, _), memory in zip(batch, memories):
            mid = str(memory["id"])
            meta[mid] = {"session": sid, "date": date, "content": text}
            session_memories[sid].append(mid)
    ingest_s = time.time() - t0
    deadline = time.time() + 1800
    # Local CPU embedding models can finish much faster than the historical
    # two-second poll interval. Avoid adding seconds of idle time to every
    # question in retrieval-only benchmark runs.
    poll_interval = max(0.05, float(os.environ.get("EMBEDDING_POLL_INTERVAL", "0.25")))
    while (left := pending_embeddings(agent.agent_id)) and time.time() < deadline:
        time.sleep(poll_interval)
    if left:
        raise RuntimeError(f"{left} memories still not embedded")
    embed_s = time.time() - t0 - ingest_s
    t1 = time.time()
    resolve_conflicts = BASELINE != "rag" and os.environ.get("RESOLVE_CONFLICTS", "true").lower() == "true"
    search_order = os.environ.get("SEARCH_ORDER", "score")
    per_session = None
    if PER_SESSION and (PER_SESSION_SCOPE == "all" or AGGREGATE.search(q["question"])):
        per_session = PER_SESSION
    context_mode = os.environ.get("CONTEXT_MODE") or None
    hits_response = client.search(
        agent.agent_id,
        q["question"][:500],
        limit=TOP_K,
        private_key=agent._private_key,
        mode=SEARCH_MODE,
        order=search_order,
        resolve_conflicts=resolve_conflicts,
        max_per_session=per_session,
        context_mode=context_mode,
        return_response=bool(context_mode),
    )
    search_ms = (time.time() - t1) * 1000
    contexts = hits_response.get("contexts", []) if isinstance(hits_response, dict) else []
    hits = hits_response.get("results", []) if isinstance(hits_response, dict) else hits_response
    if HIDE_SUPERSEDED:
        hits = [h for h in hits if not h.get("is_superseded")]
    return hits, meta, session_memories, {"ingest_s": round(ingest_s, 1), "embed_wait_s": round(embed_s, 1),
                                          "search_ms": round(search_ms, 1), "contexts": contexts}


def run_one(q):
    usage = {}
    if BASELINE in ("none", "full"):
        meta = {}
        if BASELINE == "full":
            for sid, date, session in zip(q["haystack_session_ids"], q["haystack_dates"], q["haystack_sessions"]):
                for i, text in enumerate(rounds(session)):
                    meta[f"{sid}:{i}"] = {"session": sid, "date": date, "content": text}
        ids = sorted(meta, key=lambda mid: meta[mid]["date"])
        hyp = ask(build_prompt(q, ids, meta), usage=usage)
        gold = answer_texts(q)
        return {
            "question_id": q["question_id"], "question_type": q["question_type"], "question": q["question"],
            "answer": q["answer"], "hypothesis": hyp,
            "retrieved_sessions": [], "answer_session_ids": q["answer_session_ids"], "memories": len(meta),
            "hit_evidence": [], "evidence_total": len(gold),
            "evidence_in_context": len(gold & {m["content"] for m in meta.values()}),
            "ingest_s": 0, "embed_wait_s": 0, "search_ms": 0, "prompt_tokens": usage.get("prompt_tokens", 0),
        }
    client = MemroClient(API, api_key=None)
    agent = new_agent(client)
    try:
        hits, meta, session_memories, timings = retrieve(q, client, agent)
        hyp = "(no LLM: dry run)" if os.environ.get("BENCH_NO_LLM") else answer(q, hits, meta, session_memories, usage)
        # Exchange-level evidence: which hits are exchanges LongMemEval marks
        # as holding the answer, and how many of those reached the prompt.
        gold = answer_texts(q)
        shown = {meta[i]["content"] for i in context_ids(hits, meta, session_memories)}
        return {
            "question_id": q["question_id"], "question_type": q["question_type"], "question": q["question"],
            "answer": q["answer"], "hypothesis": hyp,
            "retrieved_sessions": [meta[h["memory_id"]]["session"] for h in hits],
            "answer_session_ids": q["answer_session_ids"], "memories": len(meta),
            "hit_evidence": [meta[h["memory_id"]]["content"] in gold for h in hits],
            "evidence_total": len(gold), "evidence_in_context": len(gold & shown),
            "prompt_tokens": usage.get("prompt_tokens", 0),
            **timings,
        }
    finally:
        drop_agent(agent)


def main():
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--pilot", action="store_true", help="2 questions per type (12)")
    g.add_argument("--subset", nargs="?", const="subset_100.json", default=None, help="100-question stratified subset")
    g.add_argument("--all", action="store_true", help="all 500 questions")
    ap.add_argument("--name", default=None)
    ap.add_argument("--workers", type=int, default=6)
    args = ap.parse_args()

    data = load_data()
    if args.pilot:
        by_type = {}
        for q in sorted(data, key=lambda q: q["question_id"]):
            by_type.setdefault(q["question_type"], [])
            if len(by_type[q["question_type"]]) < 2:
                by_type[q["question_type"]].append(q)
        todo = [q for qs in by_type.values() for q in qs]
        default_name = "pilot"
    elif args.subset:
        subset_file = pathlib.Path(args.subset)
        if not subset_file.exists():
            for c in [ROOT / args.subset, BENCH / args.subset, ROOT / "subset_100.json"]:
                if c.exists():
                    subset_file = c
                    break
        subset_ids = set(json.loads(subset_file.read_text()))
        todo = [q for q in data if q["question_id"] in subset_ids]
        default_name = "baseline-100"
    else:
        todo = data
        default_name = "full"

    out_dir = RUNS / (args.name or default_name)
    out_dir.mkdir(parents=True, exist_ok=True)

    tracker = RunTracker(out_dir)
    tracker.update_metadata(
        name=out_dir.name,
        commit=get_server_commit(),
        engine_options=get_engine_options(),
        created_at=dt.datetime.utcnow().isoformat() + "Z",
        questions_total=len(todo),
    )
    set_run_tracker(tracker)

    hyp_file = out_dir / "hyp.jsonl"
    done = set()
    if hyp_file.exists():
        done = {json.loads(l)["question_id"] for l in hyp_file.read_text().splitlines() if l.strip()}
    todo = [q for q in todo if q["question_id"] not in done]
    print(f"{len(done)} done, {len(todo)} to run -> {hyp_file}", flush=True)

    lock = threading.Lock()
    stop = threading.Event()
    failed = []

    def work(q):
        if stop.is_set():
            return
        try:
            row = run_one(q)
        except BudgetExceeded as e:
            stop.set()
            failed.append(q["question_id"])
            print(f"STOP: {e}", flush=True)
            return
        except Exception as e:
            failed.append(q["question_id"])
            print(f"error {q['question_id']}: {str(e)[:200]}", flush=True)
            return
        with lock:
            with open(hyp_file, "a") as f:
                f.write(json.dumps(row) + "\n")
        print(f"ok {row['question_id']} {row['question_type']} mem={row['memories']} "
              f"ingest={row['ingest_s']}s embed={row['embed_wait_s']}s search={row['search_ms']}ms", flush=True)

    with cf.ThreadPoolExecutor(args.workers) as ex:
        list(ex.map(work, todo))

    # A run with missing answers isn't comparable; fail loudly (rerun resumes).
    if failed or stop.is_set():
        print(f"INCOMPLETE: {len(failed)} failed, stopped={stop.is_set()}; rerun the same command to resume", flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
