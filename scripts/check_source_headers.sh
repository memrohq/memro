#!/bin/sh
# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Every tracked source file must carry the copyright and license header.
# Generated, vendored and benchmark fixture files are exempt.
set -eu
missing=$(git ls-files '*.go' '*.js' '*.mjs' '*.cjs' '*.jsx' '*.ts' '*.tsx' '*.py' \
  | grep -vE '(^|/)(node_modules|dist|vendor|testdata|fixtures?)/|\.min\.js$|(^|/)bench/.*/fixture/' \
  | while read -r f; do
      head -c 600 "$f" | grep -qE 'SPDX-License-Identifier: PolyForm-Noncommercial-1\.0\.0|Code generated|DO NOT EDIT' || echo "$f"
    done)
if [ -n "$missing" ]; then
  echo "These files are missing the license header:"
  echo "$missing"
  echo
  echo "Add these two lines at the top (use # for Python, after any shebang):"
  echo "// Copyright 2026 Memro (https://memro.co), subal@memro.co"
  echo "// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0"
  exit 1
fi
echo "All source files carry the license header."
