# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""
One memory across tools: what Hermes learns, Claude Code and Codex recall
through MCP, and the reverse (#370). Skipped unless MEMRO_TEST_BASE_URL is set.
"""
import asyncio
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request

import pytest

BASE = os.getenv("MEMRO_TEST_BASE_URL")
pytestmark = pytest.mark.skipif(not BASE, reason="MEMRO_TEST_BASE_URL not set")


@pytest.fixture(scope="module")
def mcp_url():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {**os.environ, "MEMRO_BASE_URL": BASE, "MCP_TRANSPORT": "sse"}
    proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "memro_mcp.server:starlette_app", "--port", str(port),
                             "--log-level", "warning"], env=env)
    for _ in range(100):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=1)
            break
        except OSError:
            time.sleep(0.1)
    yield f"http://127.0.0.1:{port}/mcp"
    proc.terminate()
    proc.wait(timeout=10)


@pytest.fixture
def account():
    from memro import Agent, MemroClient

    owner = Agent.create(client=MemroClient(BASE))
    key = owner.client._json("POST", "/api-keys", json_body={"name": "cross-tool test"},
                             agent_id=owner.agent_id, private_key=owner._private_key)["key"]
    yield Agent.from_api_key(key, client=MemroClient(BASE, api_key=key)), key
    owner.delete_agent()


def call(url, key, client, tool, **args):
    """One tool call from a fresh MCP session, as `client` would make it."""
    from mcp import ClientSession
    from mcp.client.streamable_http import streamablehttp_client
    from mcp.types import Implementation

    async def run():
        async with streamablehttp_client(url, headers={"Authorization": f"Bearer {key}"}) as (r, w, _):
            async with ClientSession(r, w, client_info=Implementation(name=client, version="1")) as s:
                await s.initialize()
                res = await s.call_tool(tool, args)
                assert not res.isError, res.content[0].text
                return res.content[0].text

    return asyncio.run(run())


def finish(provider):
    for t in list(provider._threads):
        t.join(timeout=10)


@pytest.mark.parametrize("client", ["claude-code", "codex-mcp-client"])
def test_facts_cross_between_hermes_and_the_tool(mcp_url, account, client):
    from memro.integrations.hermes import MemroMemoryProvider

    agent, key = account
    hermes = MemroMemoryProvider(agent=agent)
    hermes.initialize("chat-1", agent_context="primary")

    # Hermes learns: its own memory files, and the same fact said in the turn.
    hermes.on_turn_start(1, "Remember the staging database runs on port 6543")
    hermes.on_memory_write("add", "memory", "The staging database runs on port 6543")
    hermes.on_memory_write("add", "user", "Ana prefers short answers")
    hermes.sync_turn("Remember the staging database runs on port 6543", "Saved.")
    finish(hermes)

    saved = {m.content: m for m in agent.get_recent(limit=20)}
    assert set(saved) == {"The staging database runs on port 6543", "Ana prefers short answers"}
    assert saved["The staging database runs on port 6543"].memory_type == "semantic"
    assert saved["Ana prefers short answers"].memory_type == "profile"
    assert {m.metadata["source"] for m in saved.values()} == {"hermes"}

    def staging_memories():
        # IDs and timestamps can contain the digits of either port.
        result = call(mcp_url, key, client, "recall", query="staging database port")
        return {row["content"] for row in json.loads(result)}

    assert "The staging database runs on port 6543" in staging_memories()
    assert "short answers" in call(mcp_url, key, client, "recall", query="Ana prefers answers")

    # The tool learns: Hermes has it at its next turn.
    call(mcp_url, key, client, "remember", content="The invoice worker retries failed jobs three times", type="semantic")
    hermes.on_turn_start(2, "How often does the invoice worker retry failed jobs?")
    recalled = hermes.prefetch("How often does the invoice worker retry failed jobs?")
    assert "retries failed jobs three times" in recalled

    # A fact edited in Hermes replaces the old one everywhere.
    hermes.on_memory_write("replace", "memory", "The staging database runs on port 7000",
                           {"previous_content": "The staging database runs on port 6543"})
    finish(hermes)
    now = staging_memories()
    assert "The staging database runs on port 7000" in now
    assert "The staging database runs on port 6543" not in now
    hermes.shutdown()
