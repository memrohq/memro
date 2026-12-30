# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Paired LongMemEval retrieval using an isolated local CPU stack. No answer model."""
import argparse
from contextlib import contextmanager
import datetime
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.parse
import uuid

ROOT = Path(__file__).resolve().parents[2]
SESSION_NS = uuid.UUID("6f1c2a8e-5b8f-4c4e-9d55-0a4f7d1c3b21")


def exchanges(q):
    """Match bench/longmemeval/run.py raw writes, including assistant evidence."""
    for sid, date, session in zip(q["haystack_session_ids"], q["haystack_dates"], q["haystack_sessions"], strict=True):
        session_id = str(uuid.uuid5(SESSION_NS, q["question_id"] + ":" + sid))
        when = datetime.datetime.strptime(date.split(" (")[0] + " " + date.split(") ")[1], "%Y/%m/%d %H:%M")
        i = 0
        while i < len(session):
            turn = session[i]
            i += 1
            user = turn["role"] == "user"
            text = ("User: " if user else "Assistant: ") + turn["content"]
            answer = bool(turn.get("has_answer"))
            if user and i < len(session) and session[i]["role"] == "assistant":
                text += "\nAssistant: " + session[i]["content"]
                answer |= bool(session[i].get("has_answer"))
                i += 1
            for start in range(0, len(text), 9500):
                yield {"content": text[start:start+9500], "memory_type": "episodic",
                       "event_date": when.isoformat() + "Z", "session_id": session_id}, answer


def score(gold, hits):
    texts = [row["content"] for row in hits]
    return {f"recall@{k}": len(set(texts[:k]) & gold) / len(gold) for k in (1, 3, 5, 10)} | {
        "hit@10": int(bool(set(texts[:10]) & gold)), "characters": sum(map(len, texts[:10]))}


def summary(rows):
    if not rows or any(row["vectors"] != row["saved"] for row in rows):
        raise ValueError("incomplete vector coverage, see per-question diagnostics")
    if any(not row["hybrid"].get("scored_vectors", 0) for row in rows):
        raise ValueError("no vector scores on one or more hybrid queries")
    out = {}
    if all("db_deadlocks_total" in row for row in rows):
        out["db_deadlocks_total"] = max(row["db_deadlocks_total"] for row in rows)
    for mode in ("keyword", "hybrid"):
        metrics = [row[mode] for row in rows]
        fields = ["recall@1", "recall@5", "recall@10", "hit@10", "characters"]
        # Older JSONL reports do not contain enough evidence to derive recall@3.
        if all("recall@3" in row for row in metrics):
            fields.insert(1, "recall@3")
        out[mode] = {k: round(statistics.mean(row[k] for row in metrics), 4) for k in fields}
        for field in ("first_ms", "repeat_ms"):
            values = sorted(row[field] for row in metrics)
            out[mode][field] = {f"p{p}": round(values[math.ceil(len(values)*p/100)-1], 2) for p in (50, 95, 99)}
    return out


def require_space(directory, gib=4):
    # This guards the local temp filesystem. Docker's VM can have a separate limit.
    if shutil.disk_usage(directory).free < gib * 1024**3:
        raise RuntimeError(f"less than {gib} GiB free on the temporary filesystem; stopping")


class Stack:
    def __init__(self, home, cli):
        self.home = home
        self.cli = cli
        self.dir = home / ".memro" / "stack"
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("MEMRO_", "COMPOSE_"))
                    and k not in ("OPENAI_API_KEY", "VOYAGE_API_KEY", "ANTHROPIC_API_KEY")}
        self.env.update(MEMRO_HOME=str(home), MEMRO_LOCAL_IMAGE=os.environ["MEMRO_LOCAL_IMAGE"],
                        MEMRO_KEYCHAIN="off", MEMRO_NO_UPDATE_CHECK="1", COMPOSE_DISABLE_ENV_FILE="1")

    def run(self, args, data=None):
        return subprocess.run(args, input=data or "", text=True, check=True, cwd=self.home,
                              env=self.env, stdout=subprocess.PIPE, timeout=360).stdout.strip()

    def compose(self, *args, data=None):
        project = json.loads((self.dir / "settings.json").read_text())["project"]
        if not re.fullmatch("memro-[0-9a-f]{16}", project):
            raise ValueError("unknown project")
        return self.run(["docker", "compose", "-p", project, "-f", str(self.dir / "compose.json"), *args], data)

    def start(self):
        result = self.run(["node", str(self.cli), "local", "up", "--embeddings", "local"])
        if "local with keyword fallback" not in result:
            raise RuntimeError("CPU model unavailable, cannot compare retrieval")
        self.port = json.loads((self.dir / "settings.json").read_text())["port"]

    def close(self):
        if (self.dir / "compose.json").exists():
            self.compose("down", "--volumes")

    def sql(self, sql):
        return self.compose("exec", "-T", "db", "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt", data=sql)

    def identity(self):
        # Only generated values enter SQL. No question data, API key or external DB URL.
        agent = secrets.token_hex(32)
        self.key = "memro_sk_" + secrets.token_urlsafe(32)
        digest = hashlib.sha256(self.key.encode()).hexdigest()
        user = uuid.uuid4()
        self.sql(f"""BEGIN;
          INSERT INTO users(id,email,tenant_id) VALUES ('{user}','{user}@example.invalid','{uuid.UUID(int=0)}');
          INSERT INTO agent_identities(id,user_id,tenant_id,created_at) VALUES ('{agent}','{user}','{uuid.UUID(int=0)}',now());
          INSERT INTO api_keys(id,tenant_id,agent_id,name,prefix,key_hash)
          VALUES (gen_random_uuid(),'{uuid.UUID(int=0)}','{agent}','Benchmark','memro_sk_','{digest}');
          COMMIT;""")
        return agent

    def request(self, path, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        try:
            conn.request("POST" if body else "GET", path, json.dumps(body).encode() if body else None,
                         {"Content-Type": "application/json", "Authorization": "Bearer " + self.key})
            res = conn.getresponse()
            if res.status != 200:
                raise RuntimeError(f"local API returned {res.status}")
            self.stages = res.getheader("Server-Timing", "")
            return json.loads(res.read())
        finally:
            conn.close()

    def measure(self, q, pairs, number, wait):
        require_space(self.home)
        agent = self.identity()
        start = time.monotonic()
        for i in range(0, len(pairs), 100):
            require_space(self.home)
            batch = [item for item, _ in pairs[i:i+100]]
            if self.request("/memories/batch", {"memories": batch})["count"] != len(batch):
                raise RuntimeError("incomplete save")
        saved = time.monotonic()
        while True:
            require_space(self.home)
            count = int(self.sql(f"""SELECT count(*) FROM memory_embeddings e
                JOIN memories m ON e.memory_id=m.id WHERE e.agent_id='{agent}'
                AND e.dims=384 AND e.model='bge-small-en-v1.5-q8_0' AND m.memory_type='episodic';"""))
            if count == len(pairs) or time.monotonic() - saved >= wait:
                break
            time.sleep(0.5)
        row = {"id": q["question_id"], "saved": len(pairs), "vectors": count,
               "save_s": round(saved-start, 3), "index_s": round(time.monotonic()-saved, 3)}
        gold = {m["content"] for m, marked in pairs if marked}
        modes = ["keyword", "hybrid"]
        for mode in (modes if number % 2 == 0 else modes[::-1]):
            route = "/search?" + urllib.parse.urlencode({"query": q["question"][:500], "limit": 10,
                                                       "mode": mode, "resolve_conflicts": "true"})
            first = time.perf_counter()
            hits = self.request(route)["results"] or []
            second = time.perf_counter()
            first_stages = self.stages
            self.request(route)
            end = time.perf_counter()
            row[mode] = score(gold, hits) | {"first_stages": first_stages, "repeat_stages": self.stages,
                                            "first_ms": round(1000*(second-first), 3),
                                            "repeat_ms": round(1000*(end-second), 3),
                                            "scored_vectors": sum(h.get("similarity") is not None for h in hits)}
        # The database belongs to this run. Count all deadlocks, including
        # retries that were invisible at the HTTP boundary.
        row["db_deadlocks_total"] = int(self.sql(
            "SELECT deadlocks FROM pg_stat_database WHERE datname=current_database();"))
        return row


@contextmanager
def isolated_stack(cli):
    root = Path(tempfile.mkdtemp(prefix="memro-eval-"))
    stack = None
    try:
        stack = Stack(root, cli)
        stack.start()
        yield stack
    finally:
        if stack is not None:
            try:
                stack.close()
            except BaseException:
                print(f"Cleanup failed. Private stack files retained at {root}. "
                      "See docs/local-retrieval.md for recovery.", file=sys.stderr)
                raise
        shutil.rmtree(root)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sources = parser.add_mutually_exclusive_group(required=True)
    sources.add_argument("--data", type=Path)
    sources.add_argument("--summarize", type=Path, help="Score completed JSONL rows without starting Docker")
    parser.add_argument("--cli", type=Path, default=ROOT / "cli/bin/memro.js")
    parser.add_argument("--questions", type=int, default=10)
    parser.add_argument("--wait", type=float, default=120)
    args = parser.parse_args()
    if args.summarize:
        rows = [json.loads(line) for line in args.summarize.read_text().splitlines() if line.strip()]
        rows = [row for row in rows if "id" in row]
        if len({row["id"] for row in rows}) != len(rows):
            parser.error("duplicate question IDs")
        print(json.dumps({"questions": len(rows), "summary": summary(rows)}))
        return
    require_space(tempfile.gettempdir(), 5)
    if args.questions < 1 or not math.isfinite(args.wait) or args.wait <= 0:
        parser.error("questions and wait must be positive")
    selected = json.loads((ROOT / "bench/longmemeval/subset_100.json").read_text())
    data = {q["question_id"]: q for q in json.loads(args.data.read_text(encoding="utf8")) if q["question_id"] in selected}
    available = [qid for qid in selected if any(marked for _, marked in exchanges(data[qid]))]
    if args.questions > len(available):
        parser.error(f"only {len(available)} questions have marked evidence")
    rows = []
    with isolated_stack(args.cli.resolve()) as stack:
        for qid in available[:args.questions]:
            q = data[qid]
            pairs = list(exchanges(q))
            row = stack.measure(q, pairs, len(rows), args.wait)
            print(json.dumps(row), flush=True)
            rows.append(row)
    print(json.dumps({"questions": len(rows), "summary": summary(rows)}))


if __name__ == "__main__":
    main()
