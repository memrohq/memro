# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Hermes running coding agents (#369). The last test needs a server started with
DEV_LOG_OTP=true: MEMRO_TEST_BASE_URL, and MEMRO_TEST_API_LOG for its log file."""
import json
import os
import time
import uuid
from types import SimpleNamespace

import pytest
import requests

from memro.integrations import hermes, hermes_tasks
from memro.integrations.hermes_tasks import PersonCommand, TaskTools, find, who

BASE = os.getenv("MEMRO_TEST_BASE_URL")
API_LOG = os.getenv("MEMRO_TEST_API_LOG")


def chat(user="42", chat_type="dm", platform="telegram", is_bot=False):
    return SimpleNamespace(platform=SimpleNamespace(value=platform), user_id=user, chat_type=chat_type, is_bot=is_bot)


def task(state="ready", id="tsk_abcdef0123456789", **extra):
    return {"id": id, "title": "Fix login", "repo": "shop", "state": state, "updated_at": "2026-12-25", **extra}


def test_who_is_typing():
    assert who(None, "cli") == ("local", True)
    assert who(None, "telegram") == (None, False)
    assert who(chat(), "telegram") == ("telegram:42", True)
    assert who(chat(chat_type="group"), "telegram") == ("telegram:42", False)
    assert who(chat(user=None), "telegram") == (None, False)
    assert who(chat(is_bot=True), "discord") == (None, False)


def test_creating_a_task_fills_in_what_the_board_needs():
    sent = []

    def request(method, path, body=None, params=None):
        sent.append(body)
        return task()

    tools = TaskTools(request)
    made = tools.create({"title": "Fix login", "brief": "It 500s", "repo": "shop", "assignee": "any:claude"})
    assert made["created"]["state"] == "waiting for an agent to pick it up"
    assert sent[0]["base"] == "main" and sent[0]["review"] == "human" and sent[0]["requires"] == {"tool": "claude"}
    tools.create({"title": "Review it", "brief": "b", "repo": "shop", "assignee": "any:codex", "after": ["tsk_1"]})
    assert "base" not in sent[1]
    assert "error" in tools.create({"title": "x", "repo": "shop"})
    assert "error" in tools.create({"title": "x", "brief": "b", "repo": "shop", "review": "agent"})
    assert len(sent) == 2


def test_updates_come_once_per_change():
    board = [task()]
    tools = TaskTools(lambda method, path, body=None, params=None: task() if method == "POST" else {"tasks": board})
    assert tools.updates() == []
    tools.create({"title": "Fix login", "brief": "b", "repo": "shop"})
    assert tools.updates() == []
    board[0] = task("review_required", result={"pr_url": "https://github.com/a/shop/pull/7", "tests": {"status": "passed"}})
    told = tools.updates()
    assert len(told) == 1 and "waiting for your review" in told[0] and "pull/7" in told[0]
    assert "/memro approve abcdef01" in told[0]
    assert tools.updates() == []


def test_news_for_scheduled_reports_survives_a_restart(tmp_path):
    board = [task(), task("completed", id="tsk_old")]

    def ask():
        return TaskTools(lambda *a: {"tasks": board}, str(tmp_path / "memro" / "news.json")).list({"news": True})["news"]

    assert [t["id"] for t in ask()] == ["tsk_abcdef0123456789"]
    assert ask() == []
    board[0] = task("running")
    assert [t["state"] for t in ask()] == ["being worked on"]


def test_short_ids_must_name_one_task():
    tasks = [task(id="tsk_abcd1111"), task(id="tsk_abcd2222")]
    assert find(tasks, "abcd1")["id"] == "tsk_abcd1111"
    assert find(tasks, "TSK_abcd2222")["id"] == "tsk_abcd2222"
    for ref in ("abcd", "abc", "ffff", ""):
        with pytest.raises(ValueError):
            find(tasks, ref)


def test_the_model_has_no_way_to_decide():
    provider = hermes.MemroMemoryProvider(agent=SimpleNamespace())
    names = {t["name"] for t in provider.get_tool_schemas()}
    assert {"memro_task_create", "memro_tasks"} <= names
    assert not [n for n in names if "approve" in n or "review" in n or "answer" in n]


def test_decisions_need_the_bound_person_in_private(tmp_path):
    secrets = {"MEMRO_API_KEY": "memro_sk_x", "MEMRO_PERSON_SESSION": "session"}
    (tmp_path / "memro").mkdir()
    (tmp_path / "memro" / "person.json").write_text(json.dumps({"person": "telegram:42"}))

    def no_requests(*args, **kwargs):
        raise AssertionError("asked the server")

    command = PersonCommand(secrets.get, secrets.__setitem__, lambda: str(tmp_path), client=no_requests)
    assert "Only the person" in command("approve abcdef01", source=chat(user="43"))
    assert "Only the person" in command("approve abcdef01", source=chat(platform="discord"))
    assert "direct message" in command("approve abcdef01", source=chat(chat_type="group"))
    assert "direct message" in command("", source=chat(chat_type="channel"))
    assert "another person" in command("", source=chat(user="43"))
    for verb in ("approve abcdef01", "login a@example.com", "code 123456", "logout"):  # an agent's shell can type these
        assert "memro-cli" in command(verb, source=None, platform="cli")
        assert "memro-cli" in command(verb, source=chat(user="42", platform="local"))
    assert "/memro login" in command("code 123456", source=chat(user="43"))
    assert command("frobnicate", source=chat()) == hermes_tasks.HELP


@pytest.mark.skipif(not (BASE and API_LOG), reason="MEMRO_TEST_BASE_URL and MEMRO_TEST_API_LOG not set")
def test_a_message_to_hermes_becomes_landed_work(tmp_path):
    def code_for(email):
        for _ in range(50):
            with open(API_LOG, encoding="utf-8", errors="replace") as f:
                codes = [json.loads(entry)["code"] for entry in f if "sign-in code" in entry and email in entry]
            if codes:
                return codes[-1]
            time.sleep(0.1)
        raise AssertionError("no sign-in code in the API log")

    def post(path, token, body, session=""):
        return requests.post(BASE + path, json=body, timeout=15,
                             headers={"Authorization": f"Bearer {token}", "X-Session-Id": session})

    email = f"owner-{uuid.uuid4().hex[:8]}@example.com"
    # Set up Hermes the way a person does: a browser approval, no pasted key.
    requests.post(BASE + "/auth/login", json={"email": email}, timeout=15).raise_for_status()
    browser = requests.post(BASE + "/auth/verify", json={"email": email, "code": code_for(email)}, timeout=15).json()["token"]
    start = requests.post(BASE + "/auth/device/code", json={"client_name": "Hermes test"}, timeout=15).json()
    post("/auth/device/approve", browser, {"user_code": start["user_code"]}).raise_for_status()
    key = requests.post(BASE + "/auth/device/token", json={"device_code": start["device_code"]}, timeout=15).json()["api_key"]

    from memro import Agent, MemroClient

    provider = hermes.MemroMemoryProvider(agent=Agent.from_api_key(key, client=MemroClient(BASE, api_key=key)))
    provider.initialize("chat-1", agent_context="primary", hermes_home=str(tmp_path))

    # The message to Hermes: its model calls the tool.
    made = json.loads(provider.handle_tool_call("memro_task_create", {
        "title": "Fix the login bug", "brief": "Login returns 500 for new users", "repo": "shop", "assignee": "any:claude"}))
    task_id = made["created"]["id"]

    # A Claude Code worker picks it up and opens a PR.
    worker = "claude-code:worker"
    post("/coordination/workers", key, {"worker_id": "w1", "machine": "m1", "repos": ["shop"], "slots_free": 1, "tools": [
        {"kind": "claude", "model": "opus", "can_commit": True, "sandbox": "worktree"}]}, worker).raise_for_status()
    claimed = post(f"/coordination/tasks/{task_id}/claim", key, {"machine": "m1", "kind": "claude", "idempotency_key": "1"}, worker)
    assert claimed.status_code == 200, claimed.text
    attempt = claimed.json()["attempt"]["attempt_id"]
    passed = {"command": "npm test", "status": "passed", "exit_code": 0, "summary": "12 passed"}
    result = {"branch": "claude/fix-login", "commit": "abc123", "pr_url": "https://github.com/acme/shop/pull/7", "tests": passed,
              "summary": "Fixed the null check", "verification": {
                  "commit": "abc123", "base": "base1", "is_descendant": True, "diff_files": ["login.js"], "tests": passed,
                  "verified_by": "memrod@m1", "at": "2026-12-25T00:00:00Z"}}
    for body in ({"to": "running"}, {"to": "review_required", "result": result}):
        moved = post(f"/coordination/tasks/{task_id}/transition", key, {**body, "attempt_id": attempt}, worker)
        assert moved.status_code == 200, moved.text

    # Hermes reports it at the next turn.
    provider.on_turn_start(2, "how is it going?")
    told = provider.prefetch("how is it going?")
    assert "waiting for your review" in told and "pull/7" in told

    # An agent's key can't approve, whatever the model is talked into.
    refused = post(f"/coordination/tasks/{task_id}/review", key, {"decision": "approve", "attempt_id": attempt}, worker)
    assert refused.status_code == 403

    secrets = {"MEMRO_API_KEY": key, "MEMRO_BASE_URL": BASE}
    command = PersonCommand(secrets.get, secrets.__setitem__, lambda: str(tmp_path))
    ref = hermes_tasks.short(task_id)
    owner, stranger, group = chat(), chat(user="666"), chat(chat_type="group")

    def state():
        return requests.get(f"{BASE}/coordination/tasks/{task_id}", headers={"Authorization": f"Bearer {key}"}, timeout=15).json()["state"]

    assert "Sign in as yourself" in command(f"approve {ref}", source=owner)

    # Someone else's Memro account doesn't get in, even with a real sign-in.
    other = f"other-{uuid.uuid4().hex[:8]}@example.com"
    command(f"login {other}", source=stranger)
    assert "different Memro account" in command(f"code {code_for(other)}", source=stranger)
    assert "MEMRO_PERSON_SESSION" not in secrets

    before = code_for(email)
    assert "sent a sign-in code" in command(f"login {email}", source=owner)
    for _ in range(50):
        if code_for(email) != before:
            break
        time.sleep(0.1)
    assert "Signed in" in command(f"code {code_for(email)}", source=owner)

    assert "Only the person" in command(f"approve {ref}", source=stranger)
    assert "direct message" in command(f"approve {ref}", source=group)
    assert state() == "review_required"
    assert "Fix the login bug" in command("", source=owner)
    assert command(f"approve {ref}", source=owner) == "Approved: Fix the login bug."
    assert state() == "approved"
    assert "isn't waiting" in command(f"approve {ref}", source=owner)

    # It lands, and Hermes says so.
    landing = post(f"/coordination/tasks/{task_id}/land", key, {"attempt_id": attempt}, worker)
    assert landing.status_code == 200, landing.text
    done = post(f"/coordination/tasks/{task_id}/transition", key,
                {"to": "completed", "main_commit": "def456", "attempt_id": attempt}, worker)
    assert done.status_code == 200, done.text
    provider.on_turn_start(3, "and now?")
    assert "Fix the login bug (shop): done" in provider.prefetch("and now?")
    provider.shutdown()
