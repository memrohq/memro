# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import pytest
import requests

from memro.integrations import hermes_setup
from memro.integrations.hermes_setup import SignInError, device_sign_in, run_setup

START = {"device_code": "dev-1", "user_code": "ABCD-1234", "interval": 3, "expires_in": 60,
         "verification_uri_complete": "https://app.memro.co/device?code=ABCD-1234"}
CREDS = {"api_key": "memro_sk_new", "agent_id": "a", "api_url": "https://api.memro.co", "mcp_url": "x"}


class Reply:
    def __init__(self, status, body):
        self.status_code, self.body, self.ok = status, body, status < 400

    def json(self):
        return self.body


class Server:
    """Answers /auth/device/code, then each queued /auth/device/token reply in turn."""

    def __init__(self, *tokens, start=None):
        self.tokens, self.start, self.now, self.waits, self.opened, self.said = list(tokens), start or Reply(200, START), 0, [], [], []

    def post(self, url, json=None, timeout=None):
        if url.endswith("/auth/device/code"):
            assert json["client_name"].startswith("Hermes on ")
            return self.start
        reply = self.tokens.pop(0) if self.tokens else Reply(400, {"error": "authorization_pending"})
        if isinstance(reply, Exception):
            raise reply
        return reply

    def sleep(self, seconds):
        self.waits.append(seconds)
        self.now += seconds

    def sign_in(self):
        return device_sign_in(out=self.said.append, open_browser=self.opened.append, sleep=self.sleep,
                              clock=lambda: self.now, post=self.post)


def test_sign_in_shows_the_code_and_waits_for_approval():
    server = Server(Reply(400, {"error": "authorization_pending"}), Reply(400, {"error": "slow_down"}),
                    requests.ConnectionError("blip"), Reply(200, CREDS))
    assert server.sign_in() == CREDS
    assert server.opened == [START["verification_uri_complete"]]
    assert any("ABCD-1234" in line for line in server.said)
    assert server.waits == [3, 3, 5, 5]
    assert not any("memro_sk_" in line for line in server.said)


@pytest.mark.parametrize("server, message", [
    (Server(), "expired"),
    (Server(Reply(400, {"error": "expired_token"})), "expired"),
    (Server(Reply(400, {"error": "invalid_grant"})), "invalid_grant"),
    (Server(start=Reply(429, {"message": "Too many requests"})), "Too many requests"),
])
def test_sign_in_failures_say_what_happened(server, message):
    with pytest.raises(SignInError, match=message):
        server.sign_in()


def test_setup_saves_the_key_then_turns_memro_on(monkeypatch):
    done = []
    assert run_setup(lambda name, default=None: None, lambda k, v: done.append((k, v)), lambda: done.append("on"),
                     out=lambda _: None, sign_in=lambda base, out: CREDS)
    assert done == [("MEMRO_API_KEY", "memro_sk_new"), "on"]


def test_setup_keeps_a_working_key_and_signs_in_again_for_a_dead_one(monkeypatch):
    signed_in = []

    def sign_in(base, out):
        signed_in.append(base)
        return CREDS

    secrets = {"MEMRO_API_KEY": "memro_sk_old", "MEMRO_BASE_URL": "https://memro.example.com"}
    for works in (True, False):
        monkeypatch.setattr(hermes_setup, "key_works", lambda key, base, works=works: works)
        assert run_setup(secrets.get, lambda k, v: None, lambda: None, out=lambda _: None, sign_in=sign_in)
    assert signed_in == ["https://memro.example.com"]


def test_a_failed_sign_in_changes_nothing():
    def refuse(base, out):
        raise SignInError("nope")

    changed = []
    assert not run_setup(lambda name, default=None: None, lambda k, v: changed.append(k), lambda: changed.append("on"),
                         out=lambda _: None, sign_in=refuse)
    assert changed == []
