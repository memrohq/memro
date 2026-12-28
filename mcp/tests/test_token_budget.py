# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""recall with token_budget packs the best memories that fit, minus superseded and duplicate ones."""
import json
import os
from types import SimpleNamespace

os.environ["MCP_TRANSPORT"] = "sse"

import memro_mcp.server as srv


def hit(i, content, score, superseded=False):
    return {"memory_id": f"m{i}", "content": content, "memory_type": "semantic", "score": score,
            "created_at": "2026-11-16T00:00:00Z", "is_superseded": superseded,
            "superseded_by": "m0" if superseded else None}


class StubClient:
    def __init__(self, results):
        self.results, self.kw = results, None

    def search(self, **kw):
        self.kw = kw
        return self.results


def recall(results, **args):
    client = StubClient(results)
    agent = SimpleNamespace(client=client, agent_id="a1", _private_key=None)
    out = srv._run_tool(agent, "s", "recall", {"query": "billing", **args})
    return json.loads(out.content[0].text), client.kw


def test_budget_drops_superseded_and_duplicates_and_fits():
    results = [
        hit(1, "Billing lives in memro-cloud.", 0.9),
        hit(2, "billing lives in  memro-cloud.", 0.8),          # duplicate after normalising
        hit(3, "Billing lived in the public repo.", 0.7, True),  # superseded
        hit(4, "x" * 2000, 0.6),                                 # too big for the budget
        hit(5, "Dodo handles payments.", 0.5),                   # smaller, still fits
    ]
    items, kw = recall(results, token_budget=100)
    assert [i["id"] for i in items] == ["m1", "m5"]
    assert kw["limit"] == 10  # room to skip superseded and duplicate ones
    assert sum(srv._tokens(i) for i in items) <= 100


def test_no_budget_keeps_old_behaviour():
    results = [hit(1, "a", 0.9), hit(2, "a", 0.8, True)]
    items, kw = recall(results)
    assert len(items) == 2 and items[1]["superseded_by"] == "m0"
    assert kw["limit"] == 5


def test_explicit_limit_wins_and_bad_budget_is_ignored():
    _, kw = recall([], token_budget=500, limit=10)
    assert kw["limit"] == 10
    _, kw = recall([], token_budget="lots")
    assert kw["limit"] == 5


def test_context_budget_keeps_grouping_and_newest_sessions_first():
    contexts = [
        {"session_id": "new", "items": [{"content": "Current plan is Orion."}]},
        {"session_id": "old", "items": [{"content": "Old plan was Cedar."}]},
    ]
    fitted = srv._fit_context_budget(contexts, 100)
    assert [c["session_id"] for c in fitted] == ["new", "old"]
    assert sum(srv._tokens(item) for c in fitted for item in c["items"]) <= 100


def test_compact_recall_preserves_text_and_session_contexts():
    results = [hit(1, "Line 1\n  Line 2 — 東京", 0.9)]
    contexts = [{"session_id": "s", "items": [{"memory_id": "m1", "matched": True}]}]
    client = StubClient(results)
    agent = SimpleNamespace(client=client, agent_id="a1", _private_key=None)
    for name in ("recall", "recall_multi_session"):
        args = {"query": "billing"}
        client.results = results
        raw = srv._run_tool(agent, "s", name, args).content[0].text
        items = json.loads(raw)
        assert items[0]["content"] == results[0]["content"]
        assert raw == json.dumps(items, separators=(",", ":"), ensure_ascii=False)
        assert "東京" in raw
        client.results = {"results": results, "contexts": contexts}
        raw = srv._run_tool(agent, "s", name, {**args, "context_mode": "session"}).content[0].text
        assert json.loads(raw) == {"results": items, "contexts": contexts}
        assert "\n" not in raw
def test_budget_asks_for_about_as_many_results_as_fit(monkeypatch):
    # #492: a 500-token budget asked the API for 50 results.
    client = StubClient([hit(i, "x", 0.9) for i in range(3)])
    agent = SimpleNamespace(client=client, agent_id="a1", _private_key=None)
    for budget, want in ((500, 16), (100, 10), (10_000, srv.MAX_LIMIT)):
        srv._run_tool(agent, "s", "recall", {"query": "q", "token_budget": budget})
        assert client.kw["limit"] == want


def test_recall_passes_on_validity_labels():
    rows = [hit(1, "Old staging host", 0.9), hit(2, "Current host", 0.8)]
    rows[0].update(fact_status="historical", valid_until="2026-12-01T00:00:00Z", inactive_reason="superseded")
    rows[1].update(fact_status="active", valid_from=None)
    agent = SimpleNamespace(client=StubClient(rows), agent_id="a1", _private_key=None)
    old, new = json.loads(srv._run_tool(agent, "s", "recall", {"query": "host"}).content[0].text)
    assert old["fact_status"] == "historical" and old["inactive_reason"] == "superseded" and old["valid_until"]
    assert not {"fact_status", "valid_from", "valid_until", "inactive_reason"} & set(new)


def test_tool_profiles(monkeypatch):
    import asyncio
    names = lambda: {t.name for t in asyncio.run(srv.list_tools())}
    monkeypatch.setenv("MEMRO_MCP_TOOLS", "lite")
    assert names() == {"recall", "remember", "update_memory"}
    monkeypatch.setenv("MEMRO_MCP_TOOLS", "developer")
    assert {"recall", "claim_task", "release_task", "get_active_work"} <= names() and "export_memories" not in names()
    monkeypatch.setenv("MEMRO_MCP_TOOLS", "lite,export_memories")
    assert names() == {"recall", "remember", "update_memory", "export_memories"}
    monkeypatch.setenv("MEMRO_MCP_TOOLS", "full")
    assert len(names()) > 20
    monkeypatch.setenv("MEMRO_MCP_TOOLS", "lite,full")  # Codex on #506: full wins
    assert len(names()) > 20


def test_connection_chooses_its_tools(monkeypatch):
    import asyncio
    monkeypatch.delenv("MEMRO_MCP_TOOLS", raising=False)
    token = srv.current_tools.set("developer")
    try:
        names = {t.name for t in asyncio.run(srv.list_tools())}
    finally:
        srv.current_tools.reset(token)
    assert "claim_task" in names and "export_memories" not in names
    assert len({t.name for t in asyncio.run(srv.list_tools())}) > 20  # no ?tools=: every tool
