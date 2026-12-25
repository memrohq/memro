# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Offline checks that a local or Claude-plan model costs nothing and never gets the OpenAI key.

    pytest -q test_free_models.py
"""
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
TEMP_LEDGER = ("import common, pathlib, tempfile\n"
               "common.LEDGER = pathlib.Path(tempfile.mkdtemp()) / 'ledger.json'\n")


def python(code, **env):
    return subprocess.run([sys.executable, "-c", code], cwd=HERE, capture_output=True, text=True,
                          env={**os.environ, **env})


def test_hosted_endpoint_is_refused():
    for url in ("https://api.example.com/v1", "http://127.0.0.1.example.com"):
        r = python("import common", CHAT_BASE_URL=url)
        assert r.returncode != 0 and "must be on this machine" in r.stderr


def test_local_chat_is_free_and_keyless():
    seen = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            seen.append((self.path, self.headers.get("Authorization")))
            out = json.dumps({"choices": [{"message": {"content": "hi"}}],
                              "usage": {"prompt_tokens": 7, "completion_tokens": 1}}).encode()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(out)

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    code = TEMP_LEDGER + ("u = {}\n"
                          "assert common.chat('qwen', [], 5, common.estimate('qwen', 9999, 5), u) == 'hi'\n"
                          "assert u['prompt_tokens'] == 7 and common.spent() == 0\n")
    r = python(code, CHAT_BASE_URL=f"http://127.0.0.1:{srv.server_port}/v1", OPENAI_API_KEY="k", BENCH_BUDGET_USD="0")
    srv.shutdown()
    assert r.returncode == 0, r.stderr
    assert seen == [("/v1/chat/completions", None)]


def test_zero_budget_blocks_openai():
    code = TEMP_LEDGER + ("def no(*a, **k): raise AssertionError('network call')\n"
                          "common.openai_post = no\n"
                          "try: common.chat('gpt-4o-mini', [], 5, common.estimate('gpt-4o-mini', 99, 5))\n"
                          "except common.BudgetExceeded: pass\n"
                          "else: raise AssertionError('not blocked')\n")
    r = python(code, CHAT_BASE_URL="", BENCH_BUDGET_USD="0")
    assert r.returncode == 0, r.stderr


def test_claude_answers_use_the_plan():
    code = ("import run\n"
            "run.claude_cli = lambda m, s, p, u=None: (m, p)\n"
            "def no(*a, **k): raise AssertionError('chat called')\n"
            "run.chat = no\n"
            "assert run.ask('q', 'claude-haiku') == ('haiku', 'q')\n")
    r = python(code, CHAT_BASE_URL="")
    assert r.returncode == 0, r.stderr
