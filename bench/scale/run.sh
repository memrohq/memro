#!/usr/bin/env bash
# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${MEMRO_TEST_DATABASE_URL:?Set a throwaway pgvector database URL with CREATEDB}"
export SCALE_ROWS=${1:-10000} SCALE_DIMS=${SCALE_DIMS:-512} SCALE_AGENTS=${SCALE_AGENTS:-210} SCALE_SAMPLES=${SCALE_SAMPLES:-100}
case "$SCALE_ROWS" in 10000|100000|1000000) ;; *) echo "Expected 10000, 100000 or 1000000" >&2; exit 2;; esac
export SCALE_OUT
SCALE_OUT=$(mktemp -d "${TMPDIR:-/tmp}/memro-scale.XXXXXXXX")
echo "Profiles and test log: $SCALE_OUT"
report="$PWD/docs/benchmarks/scale-$SCALE_ROWS.md"
(
  cd server
  MEMRO_BENCH_PUSH=1 go test -timeout 3m -count=1 -v -run '^TestIdleMachineWakeLatency$' ./internal/api
  go test -timeout 3h -count=1 -v ./internal/scale
) | tee "$SCALE_OUT/test.log"
test -s "$SCALE_OUT/cpu.pprof" && test -s "$SCALE_OUT/heap.pprof" || exit 1
{
  echo "# Engine benchmark at $SCALE_ROWS memories"
  echo
  echo "Commit $(git rev-parse --short HEAD), $(go version), $SCALE_DIMS dimensions, $SCALE_AGENTS agents, $SCALE_SAMPLES samples."
  echo
  sed -n 's/^SCALE \([^|].*\)/- \1/p' "$SCALE_OUT/test.log"
  echo
  sed -n 's/^SCALE |/|/p' "$SCALE_OUT/test.log"
} > "$report"
echo "Report: $report"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "profiles=$SCALE_OUT" >> "$GITHUB_OUTPUT"; fi
