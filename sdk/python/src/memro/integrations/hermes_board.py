# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""
Hermes' agents on the Memro board: subagents under their parent, and file claims.

Hermes runs subagents without a memory provider, so this works from plugin
hooks instead, which fire for the parent and every subagent:

- subagent_start / subagent_stop: the subagent's card under its parent.
- pre_tool_call: claim a file before `write_file` or `patch` changes it. Held by
  another agent in this checkout: wait a little, then tell the model to do
  something else first. In another checkout: go ahead, git merges those.
- on_session_end (every turn's end) / on_session_finalize: let go of the files.
- post_tool_call: a skill the agent wrote is saved, so `memro-cli skills sync`
  can install it in the other tools. Its text only, never its scripts.

Files are named <repo>/<path in repo>, exactly as Memro's hooks for Claude Code
and Codex name them, so they all see each other's claims. Memro being slow or
unreachable never blocks an edit.
"""
import glob
import hashlib
import json
import logging
import os
import platform
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
from urllib.parse import urlparse

from ..agent import Agent
from ..client import MemroClient

log = logging.getLogger(__name__)

HOLD_SECONDS = 45        # a claim outlives its last edit by this much, as in the other tools' hooks
WAIT_SECONDS = 10        # Hermes blocks the tool if a hook takes 30 s, so stay well below
POLL_SECONDS = 2
REQUEST_TIMEOUT = 3      # an edit never waits longer than this on a slow Memro
CARD_TTL = 7200
RULES_CHARS = 6000

# Keyed by Hermes' unique session ids. Module level because Hermes loads the
# provider again for every session, and the newest load's hooks serve them all.
_parents: Dict[str, str] = {}
_held: Dict[str, Set[Tuple[str, str, str]]] = {}
_lock = threading.Lock()
# One worker, so a subagent's card is never put up after it was taken down.
_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="memro-board")


def session_name(session_id: Optional[str]) -> str:
    return f"hermes:{session_id or 'default'}"


# ── Naming files as the other tools do ──────────────────────────────────────

def _git(cwd: str, *args: str) -> str:
    try:
        flags = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}  # type: ignore[attr-defined]
        return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=2, encoding="utf-8",
                              **flags).stdout.strip()  # type: ignore[call-overload]
    except (OSError, subprocess.SubprocessError, UnicodeDecodeError):
        return ""


def _posix(path: str) -> str:
    return path.replace(os.sep, "/")


def _repo_id(remote: str) -> str:
    """The id every clone of a remote shares; "" without one. Same as the CLI's repoIdentity."""
    scp = re.match(r"^[^/@]+@([^:]+):(.+)$", remote)
    if scp:
        host, path = scp.group(1), scp.group(2)
    else:
        url = urlparse(remote)
        if url.scheme not in ("https", "http", "ssh", "git"):
            return ""
        host, path = url.hostname or "", url.path
    path = re.sub(r"\.git$", "", path.strip("/"), flags=re.I).lower()
    if not host or "/" not in path:
        return ""
    return hashlib.sha256(f"{host.lower()}/{path}".encode()).hexdigest()


def locate(file: str, cwd: str) -> Dict[str, str]:
    """{"resource", "checkout", "repo_id", "repo_name"} for a file, as the CLI's locate()."""
    path = os.path.abspath(os.path.join(cwd, os.path.expanduser(file)))
    folder = os.path.dirname(path)
    while not os.path.isdir(folder) and os.path.dirname(folder) != folder:
        folder = os.path.dirname(folder)  # a new file may be in a new folder
    top = _git(folder, "rev-parse", "--show-toplevel")
    checkout = f"{_posix(top or folder)}@{platform.node()}"
    if not top:
        return {"resource": _posix(path), "checkout": checkout, "repo_id": "", "repo_name": ""}
    remote = _git(top, "remote", "get-url", "origin")
    name = re.split(r"[/:]", re.sub(r"\.git$", "", remote))[-1] if remote else ""
    if not name:
        common = _git(top, "rev-parse", "--path-format=absolute", "--git-common-dir")
        name = os.path.basename(os.path.dirname(common) if common else top)
    prefix = _git(folder, "rev-parse", "--show-prefix")
    return {"resource": f"{name}/{prefix}{_posix(os.path.relpath(path, folder))}", "checkout": checkout,
            "repo_id": _repo_id(remote), "repo_name": name.lower()}


def edited_files(tool: str, args: Dict[str, Any]) -> List[str]:
    """The files a Hermes tool call is about to change."""
    if tool not in ("write_file", "patch"):
        return []
    files = [args["path"]] if isinstance(args.get("path"), str) and args["path"] else []
    if tool == "patch" and isinstance(args.get("patch"), str):
        files += re.findall(r"^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$", args["patch"], re.M)
    return sorted(set(files))  # one order for everyone, so two agents can't wait on each other


def written_skills(tool: str, args: Dict[str, Any]) -> List[str]:
    """The skills whose SKILL.md a Hermes tool call may have written."""
    if tool != "skill_manage":
        return []
    calls = args.get("operations") if isinstance(args.get("operations"), list) else [args]
    names = [str(c.get("name") or args.get("name") or "").split("/")[-1] for c in calls
             if isinstance(c, dict) and c.get("action") in ("create", "edit", "patch")]
    return sorted({n for n in names if re.fullmatch(r"[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9_-])?", n) and ".." not in n})


def read_skill(skills: str, name: str) -> Optional[Dict[str, str]]:
    """A skill the agent wrote: {description, file}. None for one that came with Hermes."""
    try:
        with open(os.path.join(skills, ".bundled_manifest"), encoding="utf-8") as f:
            if any(line.split(":")[0].strip() == name for line in f):
                return None
    except FileNotFoundError:
        pass
    except (OSError, UnicodeError):
        return None
    found = glob.glob(os.path.join(glob.escape(skills), name, "SKILL.md")) + \
        glob.glob(os.path.join(glob.escape(skills), "*", name, "SKILL.md"))
    # A named skill can exist in several categories. Never guess which one
    # changed or follow a link out of the skills tree on an automatic upload.
    if len(found) != 1 or os.path.islink(skills):
        return None
    file = found[0]
    folder = os.path.dirname(file)
    if any(os.path.islink(p) for p in (file, folder, os.path.dirname(folder))) or not os.path.isfile(file):
        return None
    try:
        with open(file, encoding="utf-8") as f:
            text = f.read(100001)
    except (OSError, UnicodeError):
        return None
    if len(text) > 100000:
        return None
    description = skill_description(text)
    return {"description": description, "file": text} if description else None


def skill_description(text: str) -> str:
    """The description in a SKILL.md's frontmatter: plain, quoted or folded. As the CLI reads it (skills.js)."""
    front = re.match(r"^\ufeff?---[ \t]*\n(.*?)\n---[ \t]*(?:\n|$)", text, re.S)
    found = re.search(r"^description:(.*(?:\n(?:[ \t]+\S.*|[ \t]*$))*)", front.group(1), re.M) if front else None
    if not found:
        return ""
    first, *rest = found.group(1).split("\n")
    first = first.strip()
    quoted = re.match(r"""^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?=[ \t]+#|$)""", first)
    first = quoted.group(0) if quoted else re.sub(r"(?:^|[ \t])#.*", "", first).strip()
    if re.fullmatch(r"[|>][+-]?\d?", first):
        first = ""
    value = " ".join(" ".join([first, *rest]).split())
    if len(value) > 1 and value[0] == value[-1] == '"':
        try:
            return str(json.loads(value))
        except ValueError:
            return value[1:-1]
    return value[1:-1].replace("''", "'") if len(value) > 1 and value[0] == value[-1] == "'" else value


def git_folder(cwd: str) -> str:
    """The checkout `cwd` is in; "" outside git."""
    folder = os.path.abspath(cwd) if cwd else ""
    while folder and not os.path.exists(os.path.join(folder, ".git")):
        parent = os.path.dirname(folder)
        folder = parent if parent != folder else ""
    return folder


def read_rules(cwd: str) -> List[str]:
    """The "- " lines of the repo's .memro/rules.md."""
    top = git_folder(cwd)
    if not top:
        return []
    try:
        with open(os.path.join(top, ".memro", "rules.md"), encoding="utf-8") as f:
            lines = f.read(RULES_CHARS).splitlines()
    except (OSError, UnicodeDecodeError):
        return []
    return [line[2:].strip() for line in lines if line.startswith("- ") and line[2:].strip()]


def session_cwd() -> str:
    try:
        from agent.runtime_cwd import resolve_agent_cwd
        return str(resolve_agent_cwd())
    except Exception:
        return os.getcwd()


def _is_selected() -> bool:
    """Hermes can load a provider only to list it; its hooks must do nothing then."""
    try:
        from hermes_cli.config import load_config
    except ImportError:
        return True
    memory = load_config().get("memory")
    return isinstance(memory, dict) and memory.get("provider") == "memro"


# ── Hooks ───────────────────────────────────────────────────────────────────

class HermesBoard:
    def __init__(self, get_secret: Callable[..., Optional[str]], agent: Optional[Agent] = None,
                 sleep: Callable[[float], Any] = time.sleep, clock: Callable[[], float] = time.monotonic,
                 home: Callable[[], str] = lambda: "") -> None:
        self._home = home
        self._get_secret, self._given, self._sleep, self._clock = get_secret, agent, sleep, clock
        self._selected: Optional[bool] = None

    def register(self, ctx: Any) -> None:
        add = getattr(ctx, "register_hook", None)
        if add is None:  # a Hermes without plugin hooks: memory still works
            return
        for name in ("pre_tool_call", "subagent_start", "subagent_stop", "on_session_end", "on_session_finalize",
                     "post_tool_call"):
            add(name, self._guarded(getattr(self, name)))

    @staticmethod
    def _guarded(hook: Callable[..., Any]) -> Callable[..., Any]:
        def run(**kwargs: Any) -> Any:
            try:
                return hook(**kwargs)
            except Exception as e:  # never in the way of the agent's work
                log.debug("memro: %s: %s", hook.__name__, e)
                return None
        return run

    def _agent(self) -> Optional[Agent]:
        """Built per call from the calling profile's key: one process can serve several profiles."""
        if self._given is not None:
            return self._given
        if self._selected is None:
            self._selected = _is_selected()
        key = self._get_secret("MEMRO_API_KEY") if self._selected else None
        if not key:
            return None
        client = MemroClient(self._get_secret("MEMRO_BASE_URL"), api_key=key, timeout=REQUEST_TIMEOUT, max_retries=0)
        return Agent("", client=client)  # the key names the agent

    def _later(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> None:
        def run() -> None:
            try:
                fn(*args, **kwargs)
            except Exception as e:
                log.debug("memro: board: %s", e)
        _worker.submit(run)

    # Subagents

    def subagent_start(self, child_session_id: Optional[str] = None, parent_session_id: Optional[str] = None,
                       child_goal: str = "", **_: Any) -> None:
        agent = self._agent()
        if agent is None or not child_session_id:
            return
        with _lock:
            _parents[child_session_id] = parent_session_id or ""
        where = locate("_", session_cwd())
        session, task = session_name(child_session_id), " ".join(str(child_goal or "").split())[:80]
        now = time.time()
        status = {
            "v": 1, "state": "working", "event_at_ms": int(now * 1000),
            "state_since": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
            "tool": "hermes", "machine": platform.node(), "repo": where["repo_name"], "task": task,
            "platform": {"Windows": "windows", "Darwin": "mac"}.get(platform.system(), "linux"),
            "parent_session": session_name(parent_session_id),
        }
        label = "working" + (f" · {where['repo_name']}" if where["repo_name"] else "") + (f" — {task}" if task else "")
        self._later(agent.claim, f"agents/{session}", intent=label, session_id=session, ttl_seconds=CARD_TTL, status=status)

    def subagent_stop(self, child_session_id: Optional[str] = None, **_: Any) -> None:
        if child_session_id:
            self._end(child_session_id)

    def _end(self, child: str) -> None:
        with _lock:
            known = _parents.pop(child, None) is not None
        self._let_go(child)
        agent = self._agent()
        if known and agent is not None:
            session = session_name(child)
            self._later(agent.release, resource=f"agents/{session}", session_id=session)

    # Files

    def pre_tool_call(self, tool_name: str = "", args: Optional[Dict[str, Any]] = None, session_id: str = "",
                      **_: Any) -> Optional[Dict[str, str]]:
        files = edited_files(tool_name, args or {})
        agent = self._agent() if files and session_id else None
        if agent is None:
            return None
        until = self._clock() + WAIT_SECONDS
        cwd = session_cwd()
        for file in files:
            refused = self._claim(agent, session_id, locate(file, cwd), until)
            if refused:
                return {"action": "block", "message": refused}
        return None

    def _claim(self, agent: Agent, session_id: str, where: Dict[str, str], until: float) -> Optional[str]:
        session, resource = session_name(session_id), where["resource"]
        while True:
            r = agent.claim(
                resource, session_id=session, ttl_seconds=HOLD_SECONDS, repo_id=where["repo_id"],
                repo_name=where["repo_name"], hook_probe=True,
                intent=f"Hermes editing {resource.rsplit('/', 1)[-1]} [{where['checkout']}]",
            )
            if r["granted"]:
                with _lock:
                    _held.setdefault(session_id, set()).add((resource, where["repo_id"], where["repo_name"]))
                return None
            theirs = re.findall(r"\[([^\]]+@[^\]]+)\]", r.get("intent") or "")
            if theirs and theirs[0] != where["checkout"]:
                return None  # another clone or worktree: git merges the two
            if self._clock() + POLL_SECONDS >= until:
                break
            self._sleep(POLL_SECONDS)
        holder = r.get("holder_session") or r.get("holder") or "another agent"
        return (f"Memro: {resource} is being changed by {holder}, so this edit was not made. It frees up soon after that "
                "agent stops editing it. Do the rest of your task first, then read the file again (it may have changed) "
                "and retry. Don't write it through the terminal instead.")

    # Skills

    def post_tool_call(self, tool_name: str = "", args: Optional[Dict[str, Any]] = None, status: Optional[str] = None,
                       **_: Any) -> None:
        names = written_skills(tool_name, args or {}) if status in (None, "ok") else []
        agent = self._agent() if names else None
        if agent is None:
            return
        for name in names:
            skill = read_skill(os.path.join(self._home(), "skills"), name)
            if skill:
                self._later(agent.client._json, "PUT", f"/skills/{name}", json_body={**skill, "from": "hermes"},
                            agent_id=agent.agent_id, private_key=agent._private_key)

    def _let_go(self, session_id: str) -> None:
        with _lock:
            held = _held.pop(session_id, set())
        agent = self._agent() if held else None
        if agent is not None:
            for resource, repo_id, repo_name in sorted(held):
                self._later(agent.release, resource=resource, session_id=session_name(session_id), repo_id=repo_id,
                            repo_name=repo_name)

    def on_session_end(self, session_id: Optional[str] = None, **_: Any) -> None:
        if session_id:
            self._let_go(session_id)

    def on_session_finalize(self, session_id: Optional[str] = None, **_: Any) -> None:
        if not session_id:
            return
        with _lock:
            children = [c for c, parent in _parents.items() if parent == session_id]
        for child in children:
            self._end(child)
        self._let_go(session_id)
