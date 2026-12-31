# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import hashlib
import subprocess
from types import SimpleNamespace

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


def test_a_skill_the_agent_wrote_is_saved(tmp_path):
    def write(folder, name, text):
        (tmp_path / "skills" / folder / name).mkdir(parents=True)
        (tmp_path / "skills" / folder / name / "SKILL.md").write_text(text, encoding="utf-8")

    skill = "---\nname: {0}\ndescription: >-\n  Deploy\n  the shop.\n---\nRun the tests.\n"
    write("devops", "deploy-shop", skill.format("deploy-shop"))
    write("devops", "bundled", skill.format("bundled"))
    write("", "no-front", "just text")
    (tmp_path / "skills" / "devops" / "deploy-shop" / "run.sh").write_text("a script")
    (tmp_path / "skills" / ".bundled_manifest").write_text("bundled:0123\n")
    sent = []
    client = SimpleNamespace(_json=lambda method, path, json_body=None, **auth: sent.append((method, path, json_body)))
    b = HermesBoard(lambda *a: None, agent=SimpleNamespace(client=client, agent_id="", _private_key=None), home=lambda: str(tmp_path))
    b.post_tool_call(tool_name="skill_manage", status="ok", args={"operations": [
        {"action": "create", "name": "deploy-shop"}, {"action": "patch", "name": "bundled"}, {"action": "edit", "name": "no-front"},
        {"action": "create", "name": "gone"}, {"action": "edit", "name": "../../x*"}, {"action": "delete", "name": "deploy-shop"}]})
    b.post_tool_call(tool_name="skill_manage", status="error", args={"action": "edit", "name": "deploy-shop"})
    b.post_tool_call(tool_name="read_file", status="ok", args={"name": "deploy-shop"})
    settle()
    assert sent == [("PUT", "/skills/deploy-shop",
                     {"description": "Deploy the shop.", "file": skill.format("deploy-shop"), "from": "hermes"})]


@pytest.mark.parametrize("field, expected", [
    ('description: "Deploy #1." # comment', "Deploy #1."),
    ("description: >- # scope\n  Deploy #1.", "Deploy #1."),
    ("description: Deploy # scope", "Deploy"),
    ("description: Deploy: the shop", "Deploy: the shop"),
    ('description: "Say \\"hi\\" first"', 'Say "hi" first'),
    ("description: 'It''s ours'", "It's ours"),
    ("description: >-\n  Deploy\n\n  the shop.\nversion: 1", "Deploy the shop."),
    ("description: Deploy\n  the shop\nversion: 1", "Deploy the shop"),
    ("version: 1", ""),
])
def test_skill_descriptions(field, expected):
    assert hermes_board.skill_description(f"---\nname: x\n{field}\n---\nbody\ndescription: no\n") == expected


def test_skill_upload_skips_ambiguous_oversized_or_linked_files(tmp_path):
    skills = tmp_path / "skills"
    folder = skills / "example"
    folder.mkdir(parents=True)
    skill = folder / "SKILL.md"
    text = "---\ndescription: Example\n---\nBody"
    skill.write_text(text + "x" * 100000, encoding="utf-8")
    assert hermes_board.read_skill(str(skills), "example") is None
    skill.write_text(text, encoding="utf-8")
    other = skills / "group" / "example" / "SKILL.md"
    other.parent.mkdir(parents=True)
    other.write_text(text, encoding="utf-8")
    assert hermes_board.read_skill(str(skills), "example") is None
    other.unlink()
    skill.unlink()
    outside = tmp_path / "outside"
    outside.write_text(text, encoding="utf-8")
    try:
        skill.symlink_to(outside)
    except OSError:
        pytest.skip("symlinks unavailable")
    assert hermes_board.read_skill(str(skills), "example") is None


def test_written_skills_deduplicates_categories_and_uses_batch_default_name():
    args = {"name": "ops/release", "operations": [
        {"action": "patch"}, {"action": "edit", "name": "release"},
        {"action": "create", "name": "testing/smoke"}, {"action": "delete", "name": "old"},
        {"action": "edit", "name": "bad..name"}, None,
    ]}
    assert hermes_board.written_skills("skill_manage", args) == ["release", "smoke"]
    assert hermes_board.written_skills("read_file", args) == []


@pytest.mark.parametrize("invalid_file", ["SKILL.md", ".bundled_manifest"])
def test_skill_upload_skips_invalid_utf8(tmp_path, invalid_file):
    folder = tmp_path / "release"
    folder.mkdir()
    skill = folder / "SKILL.md"
    skill.write_text("---\ndescription: Release\n---\nBody", encoding="utf-8")
    target = skill if invalid_file == "SKILL.md" else tmp_path / invalid_file
    target.write_bytes(b"\xff\xfe")
    assert hermes_board.read_skill(str(tmp_path), "release") is None


def test_skill_file_limit_counts_unicode_characters(tmp_path):
    folder = tmp_path / "release"
    folder.mkdir()
    skill = folder / "SKILL.md"
    text = "---\ndescription: Release\n---\n".ljust(100_000, "界")
    skill.write_text(text, encoding="utf-8")
    assert hermes_board.read_skill(str(tmp_path), "release") == {"description": "Release", "file": text}
    skill.write_text(text + "界", encoding="utf-8")
    assert hermes_board.read_skill(str(tmp_path), "release") is None
