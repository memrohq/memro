# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Replay the same three model inputs against each live MCP tool list."""
import asyncio
import json
import os

os.environ.setdefault("MCP_TRANSPORT", "sse")
from memro_mcp import server

# Complete history is resent on each step. Keep the content identical across
# profiles so tool schema size is the only variable. No network or agent key.
HISTORY = [
    {"role": "system", "content": server.INSTRUCTIONS},
    {"role": "user", "content": "Check how we store prices and save the rounding rule."},
    {"role": "assistant", "tool": "recall", "arguments": {"query": "price storage"}},
    {"role": "tool", "name": "recall", "content": [{"id": "m1", "content": "Prices are stored in cents."}]},
    {"role": "assistant", "tool": "remember", "arguments": {"content": "Round each invoice total once to the nearest cent."}},
    {"role": "tool", "name": "remember", "content": "Remembered: Round each invoice total once to the nearest cent. (ID: m2)"},
]


async def measure(encode):
    def count(value):
        return len(encode(json.dumps(value, ensure_ascii=False, separators=(",", ":"))))

    rows = []
    for profile in ("lite", "developer", "full"):
        context = server.current_tools.set(profile)
        try:
            tools = [tool.model_dump(by_alias=True, exclude_none=True) for tool in await server.list_tools()]
        finally:
            server.current_tools.reset(context)
        required = {m["tool"] for m in HISTORY if "tool" in m}
        assert required <= {tool["name"] for tool in tools}
        inputs = [count({"tools": tools, "messages": HISTORY[:end]}) for end in (2, 4, 6)]
        rows.append((profile, len(tools), count(tools), *inputs, sum(inputs)))
    return rows


if __name__ == "__main__":
    import tiktoken

    for row in asyncio.run(measure(tiktoken.get_encoding("o200k_base").encode)):
        print("| " + " | ".join(map(str, row)) + " |")
