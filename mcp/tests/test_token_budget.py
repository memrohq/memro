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


def test_session_budget_reserves_matches_before_neighbors_and_counts_the_envelope():
    first = {"memory_id": "m1", "content": "Current plan is 東京.", "matched": True,
             "evidence": "user", "saved_by": "codex:12345678"}
    second = {"memory_id": "m2", "content": "Run the review on Tuesday.", "matched": True}
    neighbor = {"memory_id": "n", "content": "Previous discussion " * 4, "matched": False}
    contexts = [{"session_id": "new", "latest_at": "2026-12-01", "items": [neighbor, first]},
                {"session_id": "old", "latest_at": "2026-11-01", "items": [second]}]
    expected = {"contexts": [{**contexts[0], "items": [first]}, contexts[1]]}
    data = {"results": [hit(1, first["content"], .9), hit(2, second["content"], .8)], "contexts": contexts}
    budget = srv._tokens(expected)
    result, _ = recall(data, context_mode="session", token_budget=budget)
    assert result == expected
    assert srv._tokens(result) <= budget
    full, _ = recall(data, context_mode="session", token_budget=500)
    assert full == {"contexts": contexts}


def test_no_neighbor_only_groups_or_filtered_matches_in_budgeted_sessions():
    weak = {**hit(1, "Weak match", .9), "similarity": .01}
    current = hit(2, "Current answer " * 30, .8)
    items = [{"memory_id": "m1", "content": weak["content"], "matched": True},
             {"memory_id": "n", "content": "A tiny neighbor", "matched": False},
             {"memory_id": "old", "content": "Old answer", "is_superseded": True, "matched": False},
             {"memory_id": "m2", "content": current["content"], "matched": True}]
    data = {"results": [weak, current], "contexts": [{"session_id": "s", "items": items}]}
    result, _ = recall(data, context_mode="session", token_budget=80)
    assert result == {"contexts": []}
    full, _ = recall(data, context_mode="session", token_budget=500)
    assert full["contexts"][0]["items"] == [items[1], items[3]]


def test_session_budget_uses_rank_within_a_session_then_restores_chronology():
    early = {"memory_id": "m1", "content": "Earlier answer", "matched": True}
    late = {"memory_id": "m2", "content": "Best answer", "matched": True}
    data = {"results": [hit(2, late["content"], .9), hit(1, early["content"], .7)],
            "contexts": [{"session_id": "s", "items": [early, late]}]}
    expected = {"contexts": [{"session_id": "s", "items": [late]}]}
    result, _ = recall(data, context_mode="session", token_budget=srv._tokens(expected) + 2)
    assert result == expected
    result, _ = recall(data, context_mode="session", token_budget=200)
    assert result["contexts"][0]["items"] == [early, late]


def test_many_sessions_fit_the_estimated_output_budget():
    contexts = [
        {"session_id": f"sess-{n}", "latest_at": "2026-12-28T00:00:00Z",
         "items": [{"memory_id": f"{n}-{k}", "content": f"Discussion {n} {k}. " * (2 if k == 1 else 6),
                    "matched": k == 1} for k in range(3)]}
        for n in range(10)
    ]
    for budget in (100, 250, 500, 1000):
        kept = srv._fit_context_budget(contexts, budget)
        assert srv._tokens({"contexts": kept}) <= budget
        assert kept and all(any(i["matched"] for i in c["items"]) for c in kept)
        if budget >= 500:
            assert len(kept) == len(contexts)


def test_session_budget_prefers_rank_across_sessions_then_backfills_in_order():
    def match(i):
        return {"memory_id": f"m{i}", "content": f"Firing record {i}", "matched": True}

    newest = {"session_id": "new", "items": [match(3), match(2), match(4)]}
    older = {"session_id": "old", "items": [match(1)]}
    data = {"results": [hit(i, f"Firing record {i}", 1 / i) for i in range(1, 5)],
            "contexts": [newest, older]}
    for expected in [[older], [{**newest, "items": [match(2)]}, older],
                     [{**newest, "items": [match(3), match(2)]}, older], [newest, older]]:
        payload = {"contexts": expected}
        result, _ = recall(data, context_mode="session", token_budget=srv._tokens(payload))
        assert result == payload


def test_budget_keeps_dated_observations_and_restores_search_order():
    rows = [{**hit(i, f"Instrument {i}", 0.9), "session_id": session}
            for i, session in enumerate(["a", "a", "a", "b"])]
    rows[3].update(content=rows[0]["content"], event_date="2026-10-02", document_date="2026-10-03")
    rows[0].update(event_date="2026-10-01", document_date="2026-10-03")
    items, _ = recall(rows)
    assert items[3]["event_date"] == "2026-10-02" and items[3]["document_date"] == "2026-10-03"
    chosen = [items[0], items[1], items[3]]
    packed, _ = recall(rows, token_budget=sum(map(srv._tokens, chosen)))
    assert packed == chosen
    assert recall(rows, token_budget=1000)[0] == items


def test_budget_keeps_preferred_duplicate_even_across_default_document_dates():
    rows = [{**hit(i, text, 0.8), "session_id": session,
             "created_at": f"2026-11-0{i}", "document_date": f"2026-11-0{i}"}
            for i, text, session in [(1, "First", "a"), (2, "Same", "a"), (3, "Same", "b")]]
    groups = [{"session_id": "a", "items": rows[:2]}, {"session_id": "b", "items": rows[2:]}]
    assert srv._fit_context_budget(groups, 1000) == groups[:1]
    assert [x["id"] for x in recall(rows, token_budget=1000)[0]] == ["m1", "m2"]


def test_budget_bounds_session_preference_and_counts_array_bytes():
    rows = [{**hit(i, f"record {i:02}", 0.8), "session_id": "a" if i < 49 else "b"}
            for i in range(50)]
    first_two = recall(rows)[0][:2]
    budget = (srv._json_bytes(first_two) + 3) // 4
    assert recall(rows, token_budget=budget)[0] == first_two
    for n in range(20):
        one = [{"content": "東京" + "z" * n}]
        size = srv._json_bytes(one)
        assert srv._fit_budget(one, (size - 1) // 4) == []
        assert srv._fit_budget(one, (size + 3) // 4) == one


def test_long_alternate_cannot_displace_two_sessions():
    items = [{"session_id": s, "content": str(i)} for i, s in enumerate("aabcd")]
    expected = [items[i] for i in (0, 1, 3, 4)]
    budget = (srv._json_bytes(expected) + 3) // 4
    items[2]["content"] = "b" * (2 * srv._json_bytes(items[0]))
    assert srv._fit_budget(items, budget) == expected


def test_batch_turn_timestamps_do_not_turn_repeated_saves_into_new_events():
    # A batch uses one document timestamp and advances created_at per turn.
    rows = [{**hit(i, content, 0.9), "session_id": f"s{i}",
             "document_date": f"2026-05-0{i}T09:00:00Z",
             "created_at": f"2026-05-0{i}T09:00:00.002Z"}
            for i, content in [(1, "Furnace ready"), (2, "Furnace ready"), (3, "Feeder closed")]]
    flat, _ = recall(rows, token_budget=500)
    assert [r["id"] for r in flat] == ["m1", "m3"]
    assert flat[0]["document_date"] == rows[0]["document_date"]
    groups = [{"session_id": r["session_id"], "items": [{**r, "matched": True}]} for r in rows]
    assert srv._fit_context_budget(groups, 500) == [groups[0], groups[2]]
    # Distinct event times remain evidence even with identical prose.
    for i, group in enumerate(groups):
        group["items"][0]["event_date"] = rows[i]["document_date"]
    assert srv._fit_context_budget(groups, 500) == groups
