#!/usr/bin/env bash
# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
set -euo pipefail
cd "$(dirname "$0")/../../server"
: "${MEMRO_TEST_DATABASE_URL:?Set a throwaway pgvector database URL with CREATEDB}"
export SCALE_ROWS=10000 SCALE_DIMS=512 SCALE_SAMPLES=3 SCALE_AGENTS=210
export SCALE_OUT
SCALE_OUT=$(mktemp -d "${TMPDIR:-/tmp}/memro-reserve.XXXXXXXX")
report="$SCALE_OUT/reserve.md"
echo "Logs and summary: $SCALE_OUT"
echo '# Mixed load, 210 agents and a pool of 20' > "$report"
for trial in 1 2 3; do
  order=(0 5)
  if [[ $trial == 2 ]]; then order=(5 0); fi
  for reserve in "${order[@]}"; do
    log="$SCALE_OUT/$trial-$reserve.log"
    SCALE_WRITE_RESERVE=$reserve go test -count=1 -run '^TestScale$' -v ./internal/scale > "$log" 2>&1 || { tail -30 "$log"; exit 1; }
    grep -q '^SCALE | mixed claim' "$log"
    {
      echo
      echo "## Trial $trial with $reserve reserved"
      echo
      awk '/^SCALE [|]( stage|---| mixed)/ {sub(/^SCALE /, ""); print}' "$log"
    } >> "$report"
  done
done
cat "$report"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$report" >> "$GITHUB_STEP_SUMMARY"; fi
