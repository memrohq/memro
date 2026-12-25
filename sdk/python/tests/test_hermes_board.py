# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import hashlib
import subprocess

import pytest

from memro.integrations import hermes_board
from memro.integrations.hermes_board import HermesBoard, edited_files, locate


class Leases:
    """An in-memory stand-in for the coordination routes: one holder per resource."""

    def __init__(self):
        self.held, self.calls = {}, []

    def claim(self, resource, session_id=None, intent="", **fields):
        self.calls.append((resource, session_id, fields))
        holder = self.held.get(resource)
        if holder and holder[0] != session_id:
            return {"granted": False, "holder_session": holder[0], "intent": holder[1]}
        self.held[resource] = (session_id, intent)
        return {"granted": True}

    def release(self, resource=None, session_id=None, **fields):
        if self.held.get(resource, ("",))[0] == session_id:
            del self.held[resource]


@pytest.fixture
def repo(tmp_path, monkeypatch):
    folder = tmp_path / "checkout"
    folder.mkdir()
    for args in (["init", "-q"], ["remote", "add", "origin", "git@github.com:Acme/Shop.git"]):
        subprocess.run(["git", *args], cwd=folder, check=True)
    monkeypatch.setattr(hermes_board, "session_cwd", lambda: str(folder))
    return folder


@pytest.fixture
def board():
    clock = {"now": 0.0}
    b = HermesBoard(lambda *a: None, agent=Leases(), clock=lambda: clock["now"],
                    sleep=lambda s: clock.__setitem__("now", clock["now"] + s))
    yield b
    hermes_board._parents.clear()
    hermes_board._held.clear()


def settle():
    hermes_board._worker.submit(lambda: None).result(timeout=5)


def test_files_are_named_as_the_other_tools_name_them(repo):
    where = locate("new/dir/cart.py", str(repo))
    assert where["resource"] == "Shop/new/dir/cart.py"
    assert where["repo_id"] == hashlib.sha256(b"github.com/acme/shop").hexdigest()
    assert where["repo_name"] == "shop"


def test_edited_files_reads_both_patch_shapes():
    assert edited_files("write_file", {"path": "a.py", "content": ""}) == ["a.py"]
    assert edited_files("patch", {"path": "a.py", "old_string": "x"}) == ["a.py"]
    v4a = "*** Begin Patch\n*** Update File: b.py\n*** Move to: c.py\n@@\n*** Add File: a.py\n+x\n*** End Patch"
    assert edited_files("patch", {"patch": v4a}) == ["a.py", "b.py", "c.py"]
    assert edited_files("read_file", {"path": "a.py"}) == []


def test_two_subagents_on_one_file(repo, board):
    leases = board._given
    for child in ("kid-1", "kid-2"):
        board.subagent_start(child_session_id=child, parent_session_id="boss", child_goal="Fix the cart")
    settle()
    cards = {r: f["status"] for r, _, f in leases.calls if r.startswith("agents/")}
    assert set(cards) == {"agents/hermes:kid-1", "agents/hermes:kid-2"}
    assert all(c["parent_session"] == "hermes:boss" and c["state"] == "working" for c in cards.values())

    edit = {"tool_name": "write_file", "args": {"path": "cart.py", "content": "x"}}
    assert board.pre_tool_call(session_id="kid-1", **edit) is None
    refused = board.pre_tool_call(session_id="kid-2", **edit)
    assert refused["action"] == "block" and "hermes:kid-1" in refused["message"]
    assert board.pre_tool_call(session_id="kid-2", tool_name="write_file", args={"path": "other.py"}) is None

    board.subagent_stop(child_session_id="kid-1")
    settle()
    assert board.pre_tool_call(session_id="kid-2", **edit) is None
    board.on_session_finalize(session_id="boss")  # the parent stops while kid-2 is still running
    settle()
    assert leases.held == {}


def test_a_waiting_subagent_gets_the_file_when_it_frees_up(repo, board):
    edit = {"tool_name": "write_file", "args": {"path": "cart.py"}}
    board.pre_tool_call(session_id="kid-1", **edit)
    board._sleep = lambda s: board._given.held.clear()
    assert board.pre_tool_call(session_id="kid-2", **edit) is None


def test_another_checkout_does_not_block(repo, board):
    board._given.held["Shop/cart.py"] = ("codex:1", "Codex editing cart.py [/elsewhere/shop@laptop]")
    assert board.pre_tool_call(session_id="s", tool_name="write_file", args={"path": "cart.py"}) is None


def test_a_turn_ending_frees_its_files(repo, board):
    board.pre_tool_call(session_id="s", tool_name="write_file", args={"path": "cart.py"})
    board.on_session_end(session_id="s")
    settle()
    assert board._given.held == {}


def test_memro_being_down_never_blocks_an_edit(repo):
    class Down:
        def claim(self, *args, **kwargs):
            raise OSError("offline")

    hooks = {}
    ctx = type("Ctx", (), {"register_hook": lambda self, name, fn: hooks.__setitem__(name, fn)})()
    HermesBoard(lambda *a: None, agent=Down()).register(ctx)
    assert hooks["pre_tool_call"](tool_name="write_file", args={"path": "a.py"}, session_id="s") is None


def test_no_key_means_no_requests(repo):
    assert HermesBoard(lambda *a: None)._agent() is None
