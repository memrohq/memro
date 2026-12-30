# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# /// script
# dependencies = ["tiktoken"]
# ///
"""Measure offline tools/list and user guidance. Excludes client framing and results."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

import tiktoken

encoder = tiktoken.get_encoding("o200k_base")
request = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}) + "\n"
guidance = r"""
import * as rules from "./src/instructions.js";
// Older releases generated offline instructions inline in connectOffline.
process.stdout.write(rules.offlineBlock ? rules.offlineBlock(true) :
    rules.BLOCK.replace(/^.*`update_memory`.*$/m, "- If a fact changes, remember the dated correction and what it replaces."));
"""


def measure(cli, home, profile):
    def node(*args, stdin=""):
        return subprocess.check_output(["node", *args], input=stdin, text=True, cwd=cli,
                                       env=dict(os.environ, MEMRO_HOME=home, MEMRO_NO_UPDATE_CHECK="1"))

    flags = [] if profile == "default" else ["--tools", profile]
    tools = json.loads(node("bin/memro.js", "mcp", *flags, stdin=request))["result"]["tools"]
    schemas = len(encoder.encode(json.dumps(tools, ensure_ascii=False, separators=(",", ":"))))
    rules = len(encoder.encode(node("--input-type=module", "-e", guidance)))
    return dict(profile=profile, tools=len(tools), schemas=schemas, instructions=rules, total=schemas + rules)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home:
        if len(sys.argv) > 1:
            print("baseline", measure(Path(sys.argv[1]).resolve(), home, "default"))
        for profile in ("default", "lite"):
            print("current", measure(Path(__file__).resolve().parents[1], home, profile))
