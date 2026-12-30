# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import uuid
from types import SimpleNamespace
from unittest.mock import Mock

from memro_mcp.server import _run_tool


def test_conversation_and_window_are_distinct():
    agent = Mock()
    agent.remember.return_value = SimpleNamespace(id="1", content="fact")
    for tool in ("remember", "remember_with_context"):
        _run_tool(agent, "mcp:transport", tool, {"holder_session": "codex:abcd1234", "content": "fact"})
        saved = agent.remember.call_args.kwargs
        assert saved["metadata"]["agent_session"] == "codex:abcd1234"
        assert uuid.UUID(saved["session_id"])
    conversation = str(uuid.uuid4())
    _run_tool(agent, "mcp:transport", "remember", {"content": "fact", "session_id": conversation})
    assert agent.remember.call_args.kwargs["session_id"] == conversation
    assert "transport" not in str(agent.remember.call_args)
    _run_tool(agent, "codex", "remember", {"content": "fact"})
    assert agent.remember.call_args.kwargs["session_id"] is None
