# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""recall shows each memory's cosine similarity, so an agent can tell a weak match from a real one."""
import json
import os
from types import SimpleNamespace

os.environ["MCP_TRANSPORT"] = "sse"

import memro_mcp.server as srv


class StubClient:
    def __init__(self, results):
        self.results, self.kw = results, None

    def search(self, **kw):
        self.kw = kw
        return self.results


def recall(results, **args):
    agent = SimpleNamespace(client=StubClient(results), agent_id="a1", _private_key=None)
    out = srv._run_tool(agent, "s", "recall", {"query": "sourdough hydration", **args})
    return json.loads(out.content[0].text)


def hit(i, score, similarity=None):
    return {"memory_id": f"m{i}", "content": f"memory {i}", "memory_type": "semantic", "score": score,
            "created_at": "2026-12-12T00:00:00Z", **({"similarity": similarity} if similarity is not None else {})}


def test_recall_shows_similarity_beside_the_rank_score():
    # The hybrid score is rank-based (0.95 for the top hit of an unrelated query); similarity is the relevance.
    items = recall([hit(1, 0.95, 0.18), hit(2, 0.93, 0.62)], min_similarity=0)
    assert [(i["score"], i["similarity"]) for i in items] == [(0.95, 0.18), (0.93, 0.62)]


def test_recall_without_similarity_omits_the_field():
    assert "similarity" not in recall([hit(1, 0.9)])[0]


def test_token_budget_output_keeps_similarity():
    items = recall([hit(1, 0.9, 0.7)], token_budget=200)
    assert items[0]["similarity"] == 0.7


def test_recall_abstains_below_a_default_floor_unless_told_otherwise():
    hits = [hit(1, 0.95, 0.18), hit(2, 0.9, 0.25), hit(3, 0.8)]  # hit 3: a server without embeddings
    assert [i["id"] for i in recall(hits)] == ["m2", "m3"]
    client = StubClient(hits)
    srv._run_tool(SimpleNamespace(client=client, agent_id="a1", _private_key=None), "s", "recall", {"query": "q"})
    assert client.kw["min_similarity"] is None, "the default isn't sent: the server would drop hits with no similarity"
    assert [i["id"] for i in recall(hits, min_similarity=0)] == ["m1", "m2", "m3"]


def test_session_contexts_follow_the_floor():
    ctx = lambda sid, mid: {"session_id": sid, "items": [{"memory_id": mid, "matched": True}, {"memory_id": "x", "matched": False}]}
    response = {"results": [hit(1, 0.95, 0.18), hit(2, 0.9, 0.6)], "contexts": [ctx("s1", "m1"), ctx("s2", "m2")]}
    out = recall(response, context_mode="session")
    assert [c["session_id"] for c in out["contexts"]] == ["s2"]
    assert [c["session_id"] for c in recall(response, context_mode="session", min_similarity=0)["contexts"]] == ["s1", "s2"]
