#!/usr/bin/env bash
# Reproduce the LongMemEval-100 retrieval comparison (Memro, Mem0, MemPalace)
# on macOS or Linux. Free: local MiniLM embeddings, no model API calls.
#
#   bench/longmemeval/reproduce_retrieval_comparison.sh [path/to/longmemeval_s_cleaned.json]
#
# Needs: Docker, Go, Python 3.10-3.12, curl. Takes about an hour; peak RAM
# about 4 GB. Results land in bench/longmemeval/runs/reproduce-<date>/.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
OUT="$HERE/runs/reproduce-$(date +%Y%m%d-%H%M)"
WORK="$OUT/work"
DATA="${1:-$HERE/../data/longmemeval_s_cleaned.json}"
DATA_URL="https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json"
MEMPALACE_VERSION="3.12.0"
# SHA-256 of benchmarks/longmemeval_bench.py at v3.12.0 (checked 2026-12-27).
MEMPALACE_BENCH_SHA256="17e47476a6658560a36dc2152166d4df06678486fe993fa8a599b11b5426f3ee"
DB_PORT=55434 API_PORT=18090 EMBED_PORT=18091
PY="${PYTHON:-python3.12}"
mkdir -p "$WORK"

if [ ! -f "$DATA" ]; then
  echo "Downloading LongMemEval-S (about 280 MB)"
  mkdir -p "$(dirname "$DATA")"
  curl -fL --retry 3 -o "$DATA" "$DATA_URL"
fi

echo "Python environment"
"$PY" -m venv "$WORK/venv"
# shellcheck disable=SC1091
. "$WORK/venv/bin/activate"
export PIP_NO_CACHE_DIR=1
pip install -q --upgrade pip
pip install -q -e "$REPO/sdk/python" fastembed mem0ai qdrant-client "mempalace==$MEMPALACE_VERSION"
pip freeze > "$OUT/pip-freeze.txt"

echo "The 100 questions as their own dataset file (for Mem0 and MemPalace)"
SUBSET_DATA="$WORK/longmemeval_subset_100.json"
python - "$DATA" "$HERE/subset_100.json" "$SUBSET_DATA" <<'EOF'
import json, os, sys
sys.path.insert(0, os.path.dirname(sys.argv[2]))
from retrieve_only import iter_dataset_questions
wanted = set(json.load(open(sys.argv[2])))
rows = [q for q in iter_dataset_questions(sys.argv[1]) if q["question_id"] in wanted]
assert len(rows) == len(wanted), f"found {len(rows)} of {len(wanted)} subset questions"
json.dump(rows, open(sys.argv[3], "w"))
print(f"{len(rows)} questions")
EOF

cleanup() {
  [ -n "${API_PID:-}" ] && kill "$API_PID" 2>/dev/null || true
  [ -n "${EMBED_PID:-}" ] && kill "$EMBED_PID" 2>/dev/null || true
  docker rm -f memro-bench-db >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Postgres with pgvector"
docker rm -f memro-bench-db >/dev/null 2>&1 || true
docker run -d --name memro-bench-db -p "127.0.0.1:$DB_PORT:5432" \
  -e POSTGRES_USER=memro -e POSTGRES_PASSWORD=memro -e POSTGRES_DB=memro pgvector/pgvector:0.8.1-pg16 >/dev/null
until docker exec memro-bench-db pg_isready -U memro -q 2>/dev/null; do
  [ "$(docker inspect -f '{{.State.Running}}' memro-bench-db)" = true ] || { docker logs memro-bench-db; exit 1; }
  sleep 1
done

echo "Local MiniLM embeddings in OpenAI format"
LOCAL_EMBEDDING_PORT=$EMBED_PORT python "$HERE/local_embedding_proxy.py" > "$WORK/embeddings.log" 2>&1 &
EMBED_PID=$!
until curl -fs -o /dev/null -X POST "http://127.0.0.1:$EMBED_PORT/v1/embeddings" \
    -H 'Content-Type: application/json' -d '{"input":["ready"],"model":"text-embedding-3-small"}'; do
  kill -0 "$EMBED_PID" 2>/dev/null || { tail -20 "$WORK/embeddings.log"; exit 1; }
  sleep 2
done

echo "Memro API (MMR and session context: the settings measured on 2026-12-08)"
(cd "$REPO/server" && go build -o "$WORK/memro-api" ./cmd/memro-api)
PORT=$API_PORT DATABASE_URL="postgres://memro:memro@127.0.0.1:$DB_PORT/memro?sslmode=disable" \
  OPENAI_API_KEY=local-test-only EMBEDDING_BASE_URL="http://127.0.0.1:$EMBED_PORT" EMBEDDING_MODEL=text-embedding-3-small \
  RATE_LIMIT_MAX=50000 MEMORY_SOFT_CAP=100000 FILE_STORAGE_PATH="$WORK/files" MIGRATE_ON_STARTUP=true \
  SEARCH_MAX_PER_SESSION=2 SEARCH_MMR_ENABLED=true MEMORY_UPDATE_DETECTION=false \
  SEARCH_QUERY_DECOMPOSITION=false SEARCH_RERANK_ENABLED=false SEARCH_MIN_SIMILARITY=0 \
  "$WORK/memro-api" > "$WORK/memro-api.log" 2>&1 &
API_PID=$!
until curl -fs "http://127.0.0.1:$API_PORT/health" >/dev/null 2>&1; do
  kill -0 "$API_PID" 2>/dev/null || { tail -20 "$WORK/memro-api.log"; exit 1; }
  sleep 1
done

echo "1/3 Memro"
MEMRO_API="http://127.0.0.1:$API_PORT" MEMRO_SDK="$REPO/sdk/python/src" LONGMEMEVAL_DATA="$DATA" \
  python "$HERE/retrieve_only.py" --subset "$HERE/subset_100.json" --out "$OUT/memro.jsonl"

echo "2/3 Mem0 (raw turns, infer=False: no model calls)"
LONGMEMEVAL_DATA="$SUBSET_DATA" python "$HERE/mem0_full_500.py" --data "$SUBSET_DATA" \
  --index-dir "$WORK/mem0" --index-progress "$WORK/mem0-ingest.jsonl" --results "$OUT/mem0.jsonl"

echo "3/3 MemPalace $MEMPALACE_VERSION, its own benchmark script, raw mode"
curl -fsSL -o "$WORK/mempalace_longmemeval_bench.py" \
  "https://raw.githubusercontent.com/MemPalace/mempalace/v$MEMPALACE_VERSION/benchmarks/longmemeval_bench.py"
# A downloaded script runs here: refuse it unless it is exactly the one checked for this version.
echo "$MEMPALACE_BENCH_SHA256  $WORK/mempalace_longmemeval_bench.py" | shasum -a 256 -c - >/dev/null \
  || { echo "MemPalace's benchmark script for v$MEMPALACE_VERSION changed; check it and update MEMPALACE_BENCH_SHA256" >&2; exit 1; }
python "$WORK/mempalace_longmemeval_bench.py" "$SUBSET_DATA" --mode raw --granularity session \
  --out "$WORK/mempalace.jsonl" > "$WORK/mempalace.log"
# MemPalace's rows include question and corpus text; keep only IDs and ranks.
python - "$WORK/mempalace.jsonl" "$OUT/mempalace.jsonl" <<'EOF'
import json, sys
with open(sys.argv[2], "w") as out:
    for line in open(sys.argv[1]):
        row = json.loads(line)
        ranked = [i["corpus_id"] for i in row["retrieval_results"]["ranked_items"]][:10]
        out.write(json.dumps({"question_id": row["question_id"], "question_type": row["question_type"],
                              "top10_sessions": ranked}) + "\n")
EOF

echo "Paired comparison"
python "$HERE/compare_external_retrieval.py" --memro "$OUT/memro.jsonl" --other "Mem0-raw=$OUT/mem0.jsonl" \
  --out "$OUT/mem0-comparison.json" > /dev/null
python "$HERE/compare_external_retrieval.py" --memro "$OUT/memro.jsonl" --other "MemPalace-raw=$OUT/mempalace.jsonl" \
  --out "$OUT/mempalace-comparison.json" > /dev/null
python - "$OUT" <<'EOF'
import json, pathlib, sys
out = pathlib.Path(sys.argv[1])
m0 = json.loads((out / "mem0-comparison.json").read_text())
mp = json.loads((out / "mempalace-comparison.json").read_text())
print(f"\n{'System':<15}{'any session @10':>17}{'all sessions @10':>18}")
for name, s in (("Memro", m0["memro"]), ("Mem0 raw", m0["Mem0-raw"]), ("MemPalace raw", mp["MemPalace-raw"])):
    print(f"{name:<15}{s['any_session_at_10']:>12}/{s['answerable']}{s['all_sessions_at_10']:>13}/{s['answerable']}")
for name, r in (("Mem0", m0), ("MemPalace", mp)):
    p = r["paired_mcnemar"]
    print(f"Memro vs {name}: any p={p['any']['two_sided_exact_p']}, all p={p['all']['two_sided_exact_p']} (exact McNemar)")
print(f"\nResults: {out}")
EOF
rm -rf "$WORK"
