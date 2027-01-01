# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Clients learn when to use Memro from the server itself."""
import os

os.environ["MCP_TRANSPORT"] = "sse"

import anyio

import memro_mcp.server as srv


def test_initialize_carries_instructions():
    opts = srv.server.create_initialization_options()
    assert opts.instructions == srv.INSTRUCTIONS
    for must in ("recall", "remember", "secrets"):
        assert must in srv.INSTRUCTIONS


def test_a_client_receives_the_instructions():
    from mcp.client.session import ClientSession

    # The in-memory transport runs the real initialize handshake.
    async def handshake():
        from mcp.shared.memory import create_client_server_memory_streams
        async with create_client_server_memory_streams() as (client_streams, server_streams):
            async with anyio.create_task_group() as tg:
                tg.start_soon(lambda: srv.server.run(server_streams[0], server_streams[1],
                                                     srv.server.create_initialization_options(), raise_exceptions=True))
                async with ClientSession(client_streams[0], client_streams[1]) as session:
                    result = await session.initialize()
                tg.cancel_scope.cancel()
                return result

    result = anyio.run(handshake)
    assert result.instructions == srv.INSTRUCTIONS
    assert result.serverInfo.name == "memro-memory"


def test_agent_extraction_uses_single_fact_and_correction_contracts():
    from types import SimpleNamespace
    from unittest.mock import Mock

    tools = {tool.name: tool.inputSchema for tool in srv._all_tools()}
    assert "Split independent facts" in srv.INSTRUCTIONS
    assert "Skip unchanged facts" in srv.INSTRUCTIONS
    assert "is_atomic=true" in srv.INSTRUCTIONS
    assert set(tools["update_memory"]["required"]) == {"memory_id", "content", "reason"}
    agent = Mock(agent_id="fixture", _private_key=b"fixture")
    agent.remember.return_value = SimpleNamespace(content="saved", id="f1")
    agent.client._json.return_value = {"memory": {"id": "v2"}}
    for fact in [
        {"content": "The studio opened on May 5.", "event_date": "2026-05-05T10:00:00Z"},
        {"content": "The studio uses a paper ledger."},
    ]:
        args = {**fact, "project_id": "studio", "is_atomic": True}
        assert args.keys() <= tools["remember"]["properties"].keys()
        srv._run_tool(agent, "codex:fixture", "remember", args)
        sent = agent.remember.call_args.kwargs
        assert sent["content"] == fact["content"]
        assert sent["event_date"] == fact.get("event_date")
        assert sent["is_atomic"] is True
        assert sent["visibility"] == "private"
        assert sent["project_id"] == "studio"
    srv._run_tool(agent, "codex:fixture", "update_memory", {
        "memory_id": "f1", "content": "The studio opens at noon.", "reason": "Confirmed change",
    })
    assert agent.remember.call_count == 2
    assert agent.client._json.call_args.args == ("PUT", "/memory/f1")
    assert agent.client._json.call_args.kwargs["json_body"] == {
        "content": "The studio opens at noon.", "reason": "Confirmed change",
    }
