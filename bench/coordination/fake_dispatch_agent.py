#!/usr/bin/env python3
# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Small process adapter used only when MEMROD_FAKE_AGENT names this file."""

import os
import time
from pathlib import Path


mode = os.environ.get("MEMROD_FAKE_AGENT_MODE", "edit")
task_id = os.environ["MEMRO_TASK_ID"]
state_dir = Path(os.environ["MEMRO_FAKE_STATE_DIR"])
state_dir.mkdir(parents=True, exist_ok=True)

if mode == "hang":
    (state_dir / f"{task_id}.started").write_text("started", encoding="utf-8")
    while True:
        time.sleep(60)

if mode == "fail":
    raise SystemExit(41)

if mode == "empty":
    raise SystemExit(0)

if mode == "race":
    marker = state_dir / f"{task_id}.started"
    try:
        with marker.open("x", encoding="utf-8") as stream:
            stream.write("one worker ran")
    except FileExistsError:
        with marker.open("a", encoding="utf-8") as stream:
            stream.write("; duplicate worker ran")
        raise SystemExit(42)

if mode == "empty-first":
    marker = state_dir / f"{task_id}.empty-first"
    try:
        marker.open("x").close()
        raise SystemExit(0)
    except FileExistsError:
        pass

Path(f"dispatcher-{task_id}.txt").write_text(
    os.environ.get("MEMRO_FAKE_TASK_TEXT", "fake task completed") + "\n",
    encoding="utf-8",
)
