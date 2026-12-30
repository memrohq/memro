# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import builtins
import importlib
import json
import time
from types import SimpleNamespace

from memro.integrations import hermes
from memro.integrations.hermes import MemroMemoryProvider, register


class FakeAgent:
    def __init__(self):
        self.inbox = [{
            "id": "message-1",
            "resource": "inbox/hermes:session-1",
            "session_id": "codex:other",
            "intent": "Use the existing API, not a new endpoint.",
        }]
        self.claims = []
        self.releases = []
        self.intents = []
        self.saved = []
        self.recall_calls = []

    def recall(self, query, **kwargs):
        self.recall_calls.append((query, kwargs))
        return [SimpleNamespace(
            content="The Python SDK uses Agent.from_api_key.",
            memory_type="semantic",
            created_at="2026-12-01T00:00:00Z",
        )]

    def active(self, prefix=None):
        if prefix:
            return {"intents": self.inbox}
        return {"claims": self.claims}

    def claim(self, resource, **kwargs):
        self.claims.append({"resource": resource, **kwargs})

    def release(self, **kwargs):
        self.releases.append(kwargs)

    def log_intent(self, resource, intent, **kwargs):
        self.intents.append({"resource": resource, "intent": intent, **kwargs})

    def remember(self, content, type=None, **kwargs):
        record = SimpleNamespace(id="memory-1", memory_type=type or "semantic")
        self.saved.append((content, type, kwargs))
        return record


def wait_for(provider):
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        threads = list(provider._threads)
        if all(not thread.is_alive() for thread in threads):
            return
        for thread in threads:
            thread.join(timeout=0.01)
    assert all(not thread.is_alive() for thread in provider._threads)


def test_register_creates_and_registers_provider():
    registered = []
    register(SimpleNamespace(register_memory_provider=registered.append))
    assert len(registered) == 1
    assert isinstance(registered[0], MemroMemoryProvider)
    assert registered[0].name == "memro"


def test_import_and_provider_work_without_hermes(monkeypatch):
    real_import = builtins.__import__

    def no_hermes(name, *args, **kwargs):
        if name in ("agent.memory_provider", "agent.secret_scope"):
            raise ImportError("Hermes is not installed")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", no_hermes)
    loaded = importlib.reload(hermes)
    provider = loaded.MemroMemoryProvider(agent=FakeAgent())
    assert provider.name == "memro"
    assert provider.is_available()
    assert provider.get_tool_schemas()


def test_memro_connection_failure_does_not_break_initialization_or_prefetch(monkeypatch):
    def unavailable(*args, **kwargs):
        raise OSError("Memro is offline")

    monkeypatch.setattr(
        hermes,
        "get_secret",
        lambda key, default=None: "memro_sk_test" if key == "MEMRO_API_KEY" else default,
    )
    monkeypatch.setattr(hermes.Agent, "from_api_key", unavailable)
    provider = MemroMemoryProvider()

    provider.initialize("session-1", agent_context="primary")
    wait_for(provider)
    provider.on_turn_start(1, "Find a prior decision")
    assert provider.prefetch("Find a prior decision", session_id="session-1") == ""
    wait_for(provider)


def test_prefetch_returns_recall_and_each_inbox_message_once():
    agent = FakeAgent()
    provider = MemroMemoryProvider(agent=agent)
    provider.initialize("session-1", agent_context="primary", cwd="/work/project")

    provider.on_turn_start(1, "Where is the API helper?")
    first = provider.prefetch("Where is the API helper?", session_id="session-1")
    wait_for(provider)

    assert "<memro_memory>" in first and "</memro_memory>" in first
    assert "Agent.from_api_key" in first
    assert "Use the existing API" in first
    assert agent.recall_calls[0][1] == {"limit": 6, "min_score": 0.3}

    provider.on_turn_start(2, "And the second detail?")
    second = provider.prefetch("And the second detail?", session_id="session-1")
    wait_for(provider)
    assert "Agent.from_api_key" in second
    assert "Use the existing API" not in second


def test_sync_turn_saves_exchange_and_sets_idle():
    agent = FakeAgent()
    provider = MemroMemoryProvider(agent=agent)
    provider.initialize("session-1", cwd="/work/project")
    wait_for(provider)

    provider.on_turn_start(1, "Implement the provider")
    provider.sync_turn("Implement the provider", "Done.", session_id="session-1")
    wait_for(provider)

    assert agent.saved[0][1] == "episodic"
    assert "User: Implement the provider" in agent.saved[0][0]
    assert "Assistant: Done." in agent.saved[0][0]
    status = [c for c in agent.claims if c["resource"] == "agents/hermes:session-1"]
    assert any(
        c["intent"].startswith("working · project") for c in status
    )
    assert any(c["intent"].startswith("idle · project") for c in status)
    assert all(c["ttl_seconds"] == 7200 for c in status)


def test_non_primary_sessions_do_not_write():
    agent = FakeAgent()
    provider = MemroMemoryProvider(agent=agent)
    provider.initialize("child-1", agent_context="subagent")
    provider.on_turn_start(1, "Read only")
    provider.sync_turn("Read only", "No writes")
    result = json.loads(provider.handle_tool_call("memro_remember", {"content": "no"}))
    sent = json.loads(provider.handle_tool_call(
        "memro_send", {"to": "codex:other", "message": "no"}
    ))
    provider.shutdown()
    wait_for(provider)

    assert result == {"error": "only the primary session saves memories"}
    assert sent == {"error": "only the primary session sends messages"}
    assert agent.saved == []
    assert agent.claims == []
    assert agent.releases == []


def test_builtin_memory_writes_are_mirrored_by_target():
    agent = FakeAgent()
    provider = MemroMemoryProvider(agent=agent)
    provider.initialize("session-1", agent_context="primary")
    provider.on_memory_write("add", "user", "Prefers concise answers.")
    provider.on_memory_write("replace", "memory", "The service uses Python.")
    wait_for(provider)

    assert [entry[1] for entry in agent.saved] == ["profile", "semantic"]
    assert agent.saved[0][2]["metadata"]["kind"] == "user-add"
    assert agent.saved[1][2]["metadata"]["kind"] == "memory-replace"


def test_a_fact_saved_during_a_turn_is_not_stored_again_as_the_turn():
    agent = FakeAgent()
    provider = MemroMemoryProvider(agent=agent)
    provider.initialize("session-1", agent_context="primary")
    provider.on_turn_start(1, "Remember that Ana prefers short answers")
    provider.on_memory_write("add", "user", "Ana prefers short answers.")
    provider.sync_turn("Remember that Ana prefers short answers", "Saved.")
    provider.on_turn_start(2, "Which port does the API use?")
    provider.sync_turn("Which port does the API use?", "8081.")
    provider.on_turn_start(3, "x")
    provider.on_memory_write("add", "user", "Ana prefers short answers.")
    provider.sync_turn("Ana prefers short answers. Now move the billing service to Go and update its deploy script.", "Done.")
    wait_for(provider)
    kinds = sorted(entry[1] for entry in agent.saved)
    assert kinds == ["episodic", "episodic", "profile", "profile"]
    assert not any("Saved." in entry[0] for entry in agent.saved)


def test_an_edited_fact_replaces_its_memory():
    agent = FakeAgent()
    updates = []
    agent.update_memory = lambda *args: updates.append(args)
    agent.recall = lambda query, **kwargs: [SimpleNamespace(memory_id="m1", content="The API uses port 8080")]
    provider = MemroMemoryProvider(agent=agent)
    provider.initialize("session-1", agent_context="primary")
    provider.on_memory_write("replace", "memory", "The API uses port 8081.", {"previous_content": "The API uses port 8080."})
    provider.on_memory_write("replace", "memory", "Deploys are on Tuesday.", {"previous_content": "Deploys are on Monday."})
    wait_for(provider)
    assert updates == [("m1", "The API uses port 8081.", "edited in Hermes' MEMORY.md")]
    assert [entry[0] for entry in agent.saved] == ["Deploys are on Tuesday."]


def test_the_repo_rules_are_in_the_system_prompt(tmp_path, monkeypatch):
    monkeypatch.setattr(hermes, "session_cwd", lambda: "")
    (tmp_path / ".git").mkdir()
    (tmp_path / ".memro").mkdir()
    (tmp_path / ".memro" / "rules.md").write_text("# Rules\n\n- never edit generated files\n", encoding="utf-8")
    (tmp_path / "src").mkdir()
    provider = MemroMemoryProvider(agent=FakeAgent())
    provider.initialize("session-1", cwd=str(tmp_path / "src"))
    assert "- never edit generated files" in provider.system_prompt_block()
    elsewhere = MemroMemoryProvider(agent=FakeAgent())
    elsewhere.initialize("session-2")
    assert "rules.md" not in elsewhere.system_prompt_block()


def test_tools_return_json_and_send_to_target_inbox():
    agent = FakeAgent()
    provider = MemroMemoryProvider(agent=agent)
    provider.initialize("session-1", agent_context="primary")

    recalled = json.loads(provider.handle_tool_call("memro_recall", {"query": "API"}))
    saved = json.loads(provider.handle_tool_call("memro_remember", {"content": "Keep it small", "type": "profile"}))
    agents = json.loads(provider.handle_tool_call("memro_agents", {}))
    sent = json.loads(provider.handle_tool_call("memro_send", {"to": "codex:other", "message": "Ready"}))

    assert recalled["results"][0]["content"] == "The Python SDK uses Agent.from_api_key."
    assert saved == {"saved": "memory-1", "type": "profile"}
    assert agents["you"] == "hermes:session-1"
    assert sent == {"sent": "codex:other"}
    assert agent.intents[0]["resource"] == "inbox/codex:other"
    assert agent.intents[0]["session_id"] == "hermes:session-1"


def test_tool_errors_are_json_and_empty_memory_is_rejected():
    provider = MemroMemoryProvider(agent=FakeAgent())
    provider.initialize("session-1")
    result = json.loads(provider.handle_tool_call("memro_remember", {"content": "  "}))
    unknown = json.loads(provider.handle_tool_call("not_a_tool", {}))
    assert result == {"error": "content cannot be empty"}
    assert "error" in unknown
