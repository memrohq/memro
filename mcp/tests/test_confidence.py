# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import json
import os
from types import SimpleNamespace

os.environ["MCP_TRANSPORT"] = "sse"

import memro_mcp.server as srv


def test_recall_evidence_with_and_without_budget():
    hit = {"memory_id": "one", "content": "Tests passed", "memory_type": "semantic",
           "created_at": "2026-12-28", "score": 1, "evidence": "tests_passed"}
    client = SimpleNamespace(search=lambda **kw: [hit])
    agent = SimpleNamespace(client=client, agent_id="a", _private_key=None)
    for args in [{}, {"token_budget": 200}]:
        output = srv._run_tool(agent, "s", "recall", {"query": "tests", **args})
        assert json.loads(output.content[0].text)[0]["evidence"] == "tests_passed"
