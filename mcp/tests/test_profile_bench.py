# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import asyncio
import runpy
from pathlib import Path


def test_replay_measures_every_step_and_restores_the_request_profile():
    bench = runpy.run_path(str(Path(__file__).parents[1] / "bench_profile_tokens.py"))
    tools = bench["server"].current_tools
    old = tools.set("lite")
    try:
        rows = asyncio.run(bench["measure"](lambda text: text.encode()))
        assert [row[0] for row in rows] == ["lite", "developer", "full"]
        assert rows[0][-1] < rows[1][-1] < rows[2][-1]
        for _, _, schema, first, second, third, total in rows:
            assert schema < first < second < third
            assert first + second + third == total
        assert tools.get() == "lite"
    finally:
        tools.reset(old)
