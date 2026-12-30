# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Shared settings for the LongMemEval run: the OpenAI key (from ../.env, never
printed), prices, and a cost ledger that every OpenAI call goes through so the
run stops at a hard budget."""
import fcntl
import json
import os
import pathlib
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Optional

ROOT = pathlib.Path(__file__).resolve().parent
BENCH = ROOT.parent
RUNS = ROOT / "runs"
RUNS.mkdir(exist_ok=True)
LEDGER = RUNS / "ledger.json"

# USD per 1M tokens (OpenAI list prices; input, output).
PRICES = {
    "text-embedding-3-small": (0.02, 0.0),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4o": (2.50, 10.00),
}

# Where chat calls go. Unset is OpenAI. A server on this machine (Ollama,
# llama.cpp: http://127.0.0.1:11434) is free and never gets the OpenAI key.
OPENAI_URL = "https://api.openai.com"
CHAT_BASE_URL = (os.environ.get("CHAT_BASE_URL") or OPENAI_URL).rstrip("/").removesuffix("/v1")
CHAT_LOCAL = urllib.parse.urlsplit(CHAT_BASE_URL).hostname in ("127.0.0.1", "localhost", "::1", "host.docker.internal")
if CHAT_BASE_URL != OPENAI_URL and not CHAT_LOCAL:
    # A hosted endpoint bills someone, and the ledger doesn't know its prices.
    raise SystemExit(f"CHAT_BASE_URL must be on this machine, not {CHAT_BASE_URL}")
# The Claude Code program; "claude.exe" from WSL uses the Windows sign-in.
CLAUDE_BIN = os.environ.get("CLAUDE_BIN", "claude")

BUDGET_USD = float(os.environ.get("BENCH_BUDGET_USD", "10.00"))


def estimate(model: str, prompt_chars: int, max_tokens: int) -> float:
    """Generous cost guess for one call; 0 for a local server or the Claude plan."""
    if CHAT_LOCAL or model.startswith("claude-"):
        return 0.0
    pin, pout = PRICES[model]
    return prompt_chars / 3.0 * pin / 1e6 + max_tokens * pout / 1e6


def openai_key() -> str:
    """Read OPENAI_API_KEY from the environment or memro-benchmark/.env."""
    key = os.environ.get("OPENAI_API_KEY")
    for env in [
        BENCH / ".env",
        BENCH.parent / ".env",
        pathlib.Path.home() / "Documents/work/memro/memro-benchmark/.env",
        pathlib.Path.home() / "Documents/work/memro/memro/.env",
    ]:
        if not key and env.exists():
            for line in env.read_text().splitlines():
                if line.startswith("OPENAI_API_KEY="):
                    key = line.split("=", 1)[1].strip().strip('"').strip("'")
    if not key:
        raise SystemExit("OPENAI_API_KEY not found (set it or create memro-benchmark/.env)")
    return key


class BudgetExceeded(RuntimeError):
    pass


class RunTracker:
    """Tracks token usage and cost for a single run, stored in meta.json."""
    def __init__(self, run_dir: pathlib.Path):
        self.run_dir = pathlib.Path(run_dir)
        self.meta_file = self.run_dir / "meta.json"
        self._lock = threading.Lock()
        self.data = self._load()

    def _load(self) -> dict:
        if self.meta_file.exists():
            try:
                return json.loads(self.meta_file.read_text())
            except Exception:
                pass
        return {"cost_usd": 0.0, "token_usage": {}}

    def record(self, model: str, prompt_tokens: int, completion_tokens: int, cost: float):
        with self._lock:
            self.data["cost_usd"] = round(self.data.get("cost_usd", 0.0) + cost, 6)
            tu = self.data.setdefault("token_usage", {})
            m = tu.setdefault(model, {"usd": 0.0, "prompt_tokens": 0, "completion_tokens": 0, "calls": 0})
            m["usd"] = round(m["usd"] + cost, 6)
            m["prompt_tokens"] += prompt_tokens
            m["completion_tokens"] += completion_tokens
            m["calls"] += 1
            self.save()

    def update_metadata(self, **kwargs):
        with self._lock:
            for k, v in kwargs.items():
                if v is not None:
                    self.data[k] = v
            self.save()

    def save(self):
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self.meta_file.write_text(json.dumps(self.data, indent=2) + "\n")


_active_run_tracker: Optional[RunTracker] = None


def set_run_tracker(tracker: Optional[RunTracker]):
    global _active_run_tracker
    _active_run_tracker = tracker


def get_run_tracker() -> Optional[RunTracker]:
    return _active_run_tracker


def _ledger_update(fn):
    LEDGER.touch(exist_ok=True)
    with open(LEDGER, "r+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        text = f.read()
        data = json.loads(text) if text.strip() else {"total_usd": 0.0, "by_model": {}}
        result = fn(data)
        f.seek(0)
        f.truncate()
        json.dump(data, f, indent=2)
        return result


def spent() -> float:
    return _ledger_update(lambda d: d["total_usd"])


def check_budget(estimate_usd: float = 0.0) -> None:
    """Refuse a call that could take the run past the budget."""
    total = spent()
    if total + estimate_usd > BUDGET_USD:
        raise BudgetExceeded(f"budget ${BUDGET_USD:.2f} reached (spent ${total:.4f})")


def record(model: str, prompt_tokens: int, completion_tokens: int = 0, free: bool = False) -> float:
    pin, pout = (0.0, 0.0) if free else PRICES[model]
    cost = (prompt_tokens * pin + completion_tokens * pout) / 1e6

    def add(d):
        d["total_usd"] = d["total_usd"] + cost
        m = d["by_model"].setdefault(model, {"usd": 0.0, "prompt_tokens": 0, "completion_tokens": 0, "calls": 0})
        m["usd"] += cost
        m["prompt_tokens"] += prompt_tokens
        m["completion_tokens"] += completion_tokens
        m["calls"] += 1
    _ledger_update(add)

    if _active_run_tracker:
        _active_run_tracker.record(model, prompt_tokens, completion_tokens, cost)

    return cost


def openai_post(path: str, body: dict, retries: int = 8, base: str = OPENAI_URL) -> dict:
    """POST to the OpenAI API (or base) with backoff on 429/5xx. Never logs the key,
    and sends it only to OpenAI."""
    headers = {"Content-Type": "application/json"}
    if base == OPENAI_URL:
        headers["Authorization"] = f"Bearer {openai_key()}"
    req_body = json.dumps(body).encode()
    delay = 2.0
    for attempt in range(retries):
        req = urllib.request.Request(
            base + path, data=req_body, method="POST", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=120 if base == OPENAI_URL else 1800) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            msg = e.read().decode(errors="replace")[:300]
            if e.code in (429, 500, 502, 503, 504) and attempt < retries - 1:
                if "insufficient_quota" in msg:
                    raise BudgetExceeded("OpenAI says the account is out of credit (insufficient_quota)")
                time.sleep(delay)
                delay = min(delay * 2, 60)
                continue
            raise RuntimeError(f"{base}{path} HTTP {e.code}: {msg}")
        except urllib.error.URLError:
            if attempt < retries - 1:
                time.sleep(delay)
                delay = min(delay * 2, 60)
                continue
            raise
    raise RuntimeError("unreachable")


def claude_cli(model: str, system: str, message: str, usage: Optional[dict] = None) -> str:
    """One answer from `claude -p --model <model>`: the Claude plan, not the OpenAI budget.
    No tools, hooks, MCP servers or saved session, run from an empty folder. `system` replaces
    Claude Code's own system prompt (under it Haiku answered NONE for every LongMemEval session),
    and `message` goes in as the user turn (with it in the system prompt, Haiku answered NONE
    for 2 of 3 tries on a session full of facts)."""
    cwd = RUNS / "_claude_cwd"
    cwd.mkdir(exist_ok=True)
    for attempt in range(3):
        p = subprocess.run([CLAUDE_BIN, "-p", "--system-prompt", system, "--model", model,
                            "--output-format", "json", "--tools", "",
                            "--setting-sources", "local", "--strict-mcp-config", "--no-session-persistence",
                            "--disable-slash-commands"], input=message, cwd=cwd, capture_output=True, text=True,
                           timeout=300)
        try:
            out = json.loads(p.stdout)
            if not out.get("is_error"):
                if usage is not None:
                    u = out.get("usage", {})
                    usage.update(prompt_tokens=sum(u.get(k) or 0 for k in (
                        "input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")),
                        completion_tokens=u.get("output_tokens") or 0)
                return out.get("result") or ""
        except json.JSONDecodeError:
            pass
        time.sleep(20 * (attempt + 1))
    raise RuntimeError(f"claude -p failed: {(p.stdout + p.stderr)[-300:]}")


def chat(model: str, messages: list, max_tokens: int, estimate_usd: float, usage: Optional[dict] = None) -> str:
    """usage, if given, receives the call's token counts."""
    if not CHAT_LOCAL:
        check_budget(estimate_usd)
    r = openai_post("/v1/chat/completions", {"model": model, "messages": messages,
                                             "temperature": 0, "max_tokens": max_tokens}, base=CHAT_BASE_URL)
    u = r.get("usage", {})
    if usage is not None:
        usage.update(u)
    record(model, u.get("prompt_tokens", 0), u.get("completion_tokens", 0), free=CHAT_LOCAL)
    return r["choices"][0]["message"]["content"]
