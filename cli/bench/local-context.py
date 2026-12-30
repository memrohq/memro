# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# /// script
# requires-python = ">=3.11"
# dependencies = ["tiktoken"]
# ///
"""Measure a fresh offline Codex install. Excludes client framing and returned memories."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import tomllib

import tiktoken

encoder = tiktoken.get_encoding("o200k_base")
request = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}) + "\n"


def measure(cli, profile):
    with tempfile.TemporaryDirectory() as home:
        env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "TEMP", "TMP", "PATHEXT") if k in os.environ}
        env.update(MEMRO_HOME=home, MEMRO_NO_UPDATE_CHECK="1", MEMRO_KEYCHAIN="off")
        config = Path(home) / ".codex"
        flags = [] if profile == "default" else ["--tools", profile]
        start = time.monotonic()
        output = subprocess.check_output(
            ["node", cli / "bin/memro.js", "offline", "--client", "codex", *flags],
            cwd=home, env=env, encoding="utf-8", timeout=60)
        elapsed = round((time.monotonic() - start) * 1000)
        if "demo failed" in output:
            raise RuntimeError(output)
        server = tomllib.loads((config / "config.toml").read_text(encoding="utf-8"))["mcp_servers"]["memro"]
        response = subprocess.check_output([server["command"], *server["args"]], input=request, cwd=home,
                                           env=env, encoding="utf-8", timeout=10)
        tools = json.loads(response)["result"]["tools"]
        schemas = len(encoder.encode(json.dumps(tools, ensure_ascii=False, separators=(",", ":"))))
        rules = len(encoder.encode((config / "AGENTS.md").read_text(encoding="utf-8").strip()))
        return dict(profile=profile, tools=len(tools), schemas=schemas, instructions=rules, total=schemas + rules,
                    setup_ms=elapsed, demo="Local demo" in output)


if __name__ == "__main__":
    if len(sys.argv) > 1:
        print("baseline", measure(Path(sys.argv[1]).resolve(), "default"))
    for profile in ("default", "developer"):
        print("current", measure(Path(__file__).resolve().parents[1], profile))
