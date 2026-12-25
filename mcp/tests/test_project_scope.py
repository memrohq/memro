# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Project-scoped memory (ADR 0044): the hooks put project_id on memory tool calls, and the MCP server passes it on."""
import json
import os
from types import SimpleNamespace

os.environ["MCP_TRANSPORT"] = "sse"

import memro_mcp.server as srv


class Recorder:
    """Stands in for both the SDK agent and its client; records what each call got."""

    def __init__(self):
        self.calls = {}
        self.client = self

    def _record(self, name, kw, result):
        self.calls[name] = kw
        return result

    def search(self, **kw):
        return self._record("search", kw, [])

    def remember(self, **kw):
        return self._record("remember", kw, SimpleNamespace(id="m1", content=kw["content"]))

    def get_recent(self, **kw):
        return self._record("get_recent", kw, [])

    def recall_temporal(self, **kw):
        return self._record("recall_temporal", kw, [])

    def reason(self, query, **kw):
        return self._record("reason", kw, SimpleNamespace(answer="", confidence=0, why="", based_on=[], paths=[]))


def call(name, **args):
    agent = Recorder()
    agent.agent_id, agent._private_key = "a1", None
    srv._run_tool(agent, "s", name, args)
    return agent.calls


def test_memory_tools_pass_the_project_on():
    p = "github.com/memrohq/memro"
    assert call("recall", query="q", project_id=p)["search"]["project_id"] == p
    assert call("recall_multi_session", query="q", project_id=p)["search"]["project_id"] == p
    assert call("get_recent_memories", project_id=p)["get_recent"]["project_id"] == p
    assert call("search_temporal", query="q", project_id=p)["recall_temporal"]["project_id"] == p
    saved = call("remember", content="c", project_id=p, scope="global")["remember"]
    assert (saved["project_id"], saved["scope"]) == (p, "global")
    assert call("remember_with_context", content="c", project_id=p)["remember"]["project_id"] == p
    assert call("mee_reason", query="why", project_id=p)["reason"]["project_id"] == p


def test_without_a_project_nothing_is_scoped():
    assert call("recall", query="q")["search"]["project_id"] is None
    assert call("remember", content="c")["remember"]["project_id"] is None


def test_memory_tools_offer_project_id_and_coordination_tools_do_not():
    tools = {t.name: t.inputSchema["properties"] for t in srv._all_tools()}
    for name in srv.PROJECT_TOOLS:
        assert tools[name]["project_id"] == srv.PROJECT_PROP, name
    assert "project_id" not in tools["claim_task"]
    assert tools["remember"]["scope"]["enum"] == ["project", "global"]
