# Copyright 2027 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import os
from types import SimpleNamespace

os.environ["MCP_TRANSPORT"] = "sse"

import memro_mcp.server as srv


def test_importance_budget():
    status = {"content": "alpha beta gamma delta epsilon zeta eta theta iota kappa", "score": 1, "importance": 1}
    rule = {"content": "alpha beta gamma delta epsilon zeta eta theta iota", "score": .9, "importance": 3}
    rows = [status, rule]
    budget = (srv._json_bytes(status) + 5) // 4
    assert srv._fit_budget(rows, 1000) == rows
    assert srv._fit_budget(rows, budget) == [rule]
    assert srv._fit_budget([status, dict(rule, score=.5)], budget) == [status]
    assert srv._fit_budget([status, dict(rule, is_superseded=True)], budget) == [status]


def test_remember_importance_override():
    calls = []

    def save(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(id="id", content=kwargs["content"])

    agent = SimpleNamespace(remember=save)
    for level in (True, 0, 4, 2):
        result = srv._run_tool(agent, "", "remember", {"content": "status", "importance": level})
        assert result.isError == (level != 2)
    assert len(calls) == 1
    assert calls[0]["metadata"]["importance"] == 2
