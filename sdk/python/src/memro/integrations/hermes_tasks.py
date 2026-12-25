# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""
Hermes as the manager of your coding agents (Memro tasks, ADR 0048).

Two separate doors, on purpose:

- The model gets tools that create and read tasks, with the agent's API key.
- A person's decisions (approve, request changes, answer) are only the `/memro`
  chat command. Hermes hands a slash command to this code directly, so neither
  the model nor text it read can make one. It acts with the person's own Memro
  sign-in, never the API key, and only for the chat user who signed in, in a
  direct message (ADR 0050). The server checks the session again and audits it.
  Not from the terminal: an agent with a shell can run `hermes chat -q "/memro
  approve …"`, which looks the same as the person typing it.
"""
import json
import logging
import os
import re
from typing import Any, Callable, Dict, List, Optional, Tuple

from ..client import MemroClient, MemroError

log = logging.getLogger(__name__)

PERSON_ENV = "MEMRO_PERSON_SESSION"
FINISHED = ("completed", "cancelled")
STATE_WORDS = {
    "queued": "waiting for an earlier task",
    "ready": "waiting for an agent to pick it up",
    "claimed": "picked up",
    "running": "being worked on",
    "waiting_for_input": "waiting for your answer",
    "review_required": "waiting for your review",
    "changes_requested": "changes requested",
    "approved": "approved",
    "landing": "being merged",
    "completed": "done",
    "failed": "failed",
    "blocked": "blocked",
    "needs_attention": "stuck, needs attention",
    "cancelled": "cancelled",
}

TOOLS: List[Dict[str, Any]] = [
    {
        "name": "memro_task_create",
        "description": "Give a coding agent (Claude Code, Codex) a task on the user's Memro board. Only when the user "
                       "asks for work to be done. For \"have Codex review it\", create a second task with `after` set "
                       "to the first one's id.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "A few words"},
                "brief": {"type": "string", "description": "Everything the agent needs: the goal, constraints and how "
                                                           "to tell it is done. It can't see this chat."},
                "repo": {"type": "string", "description": "The repo's name, such as shop"},
                "assignee": {"type": "string", "description": "any:claude, any:codex, or a session from memro_agents. "
                                                              "Leave out for any agent."},
                "base": {"type": "string", "description": "Branch to start from (default main)"},
                "after": {"type": "array", "items": {"type": "string"}, "description": "Ids of tasks to finish first"},
                "review": {"type": "string", "enum": ["human", "none"],
                           "description": "human (default): the user approves before it lands. none only if the user said so."},
                "test_command": {"type": "string", "description": "Command that must pass, if known"},
            },
            "required": ["title", "brief", "repo"],
        },
    },
    {
        "name": "memro_tasks",
        "description": "The coding agents' tasks and what each is waiting for. With `id`, one task with its history. With "
                       "`news`, only what changed since `news` was last asked for (for scheduled reports). To approve, "
                       "request changes or answer, tell the user the /memro command shown; you can't do it for them.",
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "repo": {"type": "string"},
                "news": {"type": "boolean"},
            },
        },
    },
]

HELP = """Memro commands:
/memro - what your agents are doing and what waits for you
/memro approve <task> - approve finished work
/memro changes <task> <what to change>
/memro answer <task> <your answer>
/memro login <email> - sign in as yourself, needed for the three above
/memro logout"""


def short(task_id: str) -> str:
    return re.sub(r"^[a-z]+_", "", str(task_id))[:8]


def describe(task: Dict[str, Any]) -> Dict[str, Any]:
    """What the model and the person need to know about a task."""
    state = task.get("state", "")
    out: Dict[str, Any] = {"id": task.get("id"), "title": task.get("title"), "repo": task.get("repo"),
                           "state": STATE_WORDS.get(state, state), "assignee": task.get("assignee") or "any agent"}
    worker = ((task.get("attempt") or {}).get("worker") or {}).get("session")
    if worker:
        out["agent"] = worker
    result = task.get("result") or {}
    if result.get("pr_url"):
        out["pr"] = result["pr_url"]
    tests = result.get("tests") or {}
    if tests.get("status"):
        out["tests"] = tests["status"]
    if result.get("summary"):
        out["summary"] = result["summary"][:400]
    question = task.get("question") or {}
    if state == "waiting_for_input" and question.get("text"):
        out["question"] = question["text"][:600]
        out["user_can_reply"] = f"/memro answer {short(task['id'])} <answer>"
    if state == "review_required":
        out["user_can_reply"] = f"/memro approve {short(task['id'])}  or  /memro changes {short(task['id'])} <what>"
    if task.get("blocked_reason"):
        out["blocked_because"] = task["blocked_reason"][:200]
    return out


def line(task: Dict[str, Any]) -> str:
    """One line of text for a task."""
    d = describe(task)
    text = f"{short(task['id'])} {d['title']} ({d['repo']}): {d['state']}"
    for name in ("tests", "pr", "question"):
        if d.get(name):
            text += f"; {name}: {d[name]}"
    return text + (f"\n    {d['user_can_reply']}" if "user_can_reply" in d else "")


def _mark(task: Dict[str, Any]) -> str:
    """Changes whenever there is something new to report about the task."""
    d = describe(task)
    return "|".join(str(d.get(k, "")) for k in ("state", "pr", "tests", "question"))


def changed(tasks: List[Dict[str, Any]], seen: Dict[str, str]) -> List[Dict[str, Any]]:
    """The tasks with something new since `seen`, which is brought up to date."""
    news = [t for t in tasks if seen.get(t["id"]) != _mark(t)]
    seen.update({t["id"]: _mark(t) for t in news})
    return news


def _read(path: str) -> Dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write(path: str, data: Dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, path)


class TaskTools:
    """The model's task tools, on the provider's own connection."""

    def __init__(self, request: Callable[..., Any], news_file: str = "") -> None:
        self._request, self._news_file = request, news_file
        self._mine: Dict[str, str] = {}  # tasks created in this session, as last reported

    def create(self, args: Dict[str, Any]) -> Dict[str, Any]:
        title, brief, repo = (str(args.get(k) or "").strip() for k in ("title", "brief", "repo"))
        if not (title and brief and repo):
            return {"error": "give `title`, `brief` and `repo`"}
        review = args.get("review") or "human"
        if review not in ("human", "none"):
            return {"error": "review must be human or none"}
        after = [str(a) for a in args.get("after") or []]
        body: Dict[str, Any] = {"title": title, "brief": brief, "repo": repo, "review": review, "after": after,
                                "assignee": str(args.get("assignee") or "").strip()}
        base = str(args.get("base") or "").strip()
        if base or not after:  # a follow-up starts from the task before it
            body["base"] = base or "main"
        if body["assignee"].startswith("any:"):
            body["requires"] = {"tool": body["assignee"][4:]}
        if str(args.get("test_command") or "").strip():
            body["test_command"] = str(args["test_command"]).strip()
        try:
            task = self._request("POST", "/coordination/tasks", body)
        except MemroError as e:
            if e.status_code == 409:
                return {"error": "Someone is already on something very similar; check memro_tasks and memro_agents, "
                                 "and ask the user before creating another."}
            raise
        self._mine[task["id"]] = _mark(task)
        return {"created": describe(task)}

    def list(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if args.get("id"):
            task = find(self._all(), str(args["id"]))
            events = self._request("GET", f"/coordination/tasks/{task['id']}/events").get("events") or []
            return {"task": describe(task), "history": [
                {"at": e.get("at"), "what": e.get("to") or e.get("type"), "note": str(e.get("note") or "")[:200]}
                for e in events[-15:]]}
        tasks = self._all(args.get("repo"))
        if args.get("news"):
            seen = _read(self._news_file) if self._news_file else {}
            first = not seen
            news = changed(tasks, seen)
            if self._news_file:
                _write(self._news_file, {t["id"]: seen[t["id"]] for t in tasks})
            if first:  # a first report is the open work, not everything that ever happened
                news = [t for t in news if t.get("state") not in FINISHED]
            return {"news": [describe(t) for t in news[:30]]}
        still_open = [t for t in tasks if t.get("state") not in FINISHED]
        done = [t for t in tasks if t.get("state") in FINISHED]
        done.sort(key=lambda t: t.get("updated_at") or "", reverse=True)
        return {"open": [describe(t) for t in still_open[:30]], "recently_finished": [describe(t) for t in done[:5]]}

    def updates(self) -> List[str]:
        """What happened since last turn to the tasks this session created."""
        if not self._mine:
            return []
        return [line(t) for t in changed([t for t in self._all() if t["id"] in self._mine], self._mine)]

    def _all(self, repo: Optional[str] = None) -> List[Dict[str, Any]]:
        return self._request("GET", "/coordination/tasks", None, {"repo": repo} if repo else None).get("tasks") or []


def find(tasks: List[Dict[str, Any]], ref: str) -> Dict[str, Any]:
    """The task a full or shortened id names."""
    ref = ref.strip().lower()
    hits = [t for t in tasks if t["id"].lower() == ref or (len(ref) >= 4 and short(ref) and
            re.sub(r"^[a-z]+_", "", t["id"].lower()).startswith(re.sub(r"^[a-z]+_", "", ref)))]
    if len(hits) != 1:
        raise ValueError(f"No task {ref}." if not hits else f"More than one task starts with {ref}; use more of the id.")
    return hits[0]


# ── The person's command ────────────────────────────────────────────────────

LOCAL = ("cli", "tui", "desktop", "local", "")


def who(source: Any, platform: str) -> Tuple[Optional[str], bool]:
    """(chat identity, is this a private place). Identity is None when it can't be told."""
    if source is None:  # typed at this machine's own Hermes
        return ("local", True) if (platform or "").lower() in LOCAL else (None, False)
    name = getattr(getattr(source, "platform", None), "value", None) or str(getattr(source, "platform", "") or "")
    if name.lower() in LOCAL and name:
        return "local", True
    user = getattr(source, "user_id", None)
    if not name or not user or getattr(source, "is_bot", False):
        return None, False
    return f"{name}:{user}", getattr(source, "chat_type", "") == "dm"


class PersonCommand:
    """`/memro …`, typed by a person."""

    def __init__(self, get_secret: Callable[..., Optional[str]], save_secret: Callable[[str, str], Any],
                 home: Callable[[], str], client: Callable[..., MemroClient] = MemroClient) -> None:
        self._get_secret, self._save_secret, self._home, self._client = get_secret, save_secret, home, client

    def __call__(self, raw_args: str = "", *, source: Any = None, platform: str = "", **_: Any) -> str:
        verb, _sep, rest = str(raw_args or "").strip().partition(" ")
        try:
            return self._run(verb.lower(), rest.strip(), *who(source, platform))
        except (MemroError, ValueError) as e:
            return f"Memro: {e}"
        except Exception as e:
            log.debug("memro: /memro %s: %s", verb, e)
            return "Couldn't reach Memro. Nothing was changed; try again."

    def _run(self, verb: str, rest: str, me: Optional[str], private: bool) -> str:
        if verb not in ("", "status", "tasks", "login", "code", "logout", "approve", "changes", "answer"):
            return HELP
        if not private or me is None:
            return "Send /memro to Hermes in a direct message: it shows your work and acts as you."
        if me == "local" and verb not in ("", "status", "tasks"):
            return ("At this computer, use `npx memro-cli login` and `npx memro-cli task approve <task>`. "
                    "/memro decides only from a chat app, where Hermes knows who is typing.")
        if verb == "login":
            return self._login(rest, me)
        if verb == "code":
            return self._code(rest, me)
        state = _read(self._file())
        if verb in ("", "status", "tasks"):
            # Before anyone has signed in, Hermes' own access rules decide who may look.
            if state.get("person") not in (None, me) and me != "local":
                return "This Hermes is linked to another person's Memro."
            return self._status()
        token = self._get_secret(PERSON_ENV)
        if state.get("person") != me or not token:
            return ("Only the person who signed in to Memro here can do that." if state.get("person") and token
                    else "Sign in as yourself first: /memro login you@example.com")
        if verb == "logout":
            self._save_secret(PERSON_ENV, "")
            _write(self._file(), {})
            return "Signed out. Approvals from chat are off."
        return self._decide(verb, rest, token)

    def _decide(self, verb: str, rest: str, token: str) -> str:
        ref, _sep, text = rest.partition(" ")
        text = text.strip()
        if not ref or (verb != "approve" and not text):
            return HELP
        if verb == "approve" and text:
            return "approve takes no text. To ask for something first: /memro changes <task> <what to change>"
        api = self._as_person(token)
        try:
            task = find(self._get(api, "/coordination/tasks")["tasks"], ref)
            attempt = (task.get("attempt") or {}).get("attempt_id")
            if not attempt:
                return f"Nobody has worked on “{task['title']}” yet."
            if verb == "answer":
                api._json("POST", f"/coordination/tasks/{task['id']}/answer", json_body={"answer": text, "attempt_id": attempt})
                return f"Answered. The agent on “{task['title']}” continues."
            body = {"decision": "approve" if verb == "approve" else "changes", "attempt_id": attempt}
            if text:
                body["note"] = text
            api._json("POST", f"/coordination/tasks/{task['id']}/review", json_body=body)
        except MemroError as e:
            if e.status_code == 401:
                return "Your Memro sign-in has expired. Sign in again: /memro login you@example.com"
            if e.status_code == 409:
                return "That task isn't waiting for this any more. See /memro for where it is now."
            raise
        return f"Approved: {task['title']}." if verb == "approve" else f"Asked for changes on “{task['title']}”."

    def _status(self) -> str:
        api = self._as_agent()
        tasks = self._get(api, "/coordination/tasks").get("tasks") or []
        claims = self._get(api, "/coordination/active").get("claims") or []
        cards = [re.sub(r"( \[[^\]]+\])+$", "", str(c.get("reason") or "")) + f"  ({c.get('session_id')})"
                 for c in claims if str(c.get("resource", "")).startswith("agents/")]
        waiting = [t for t in tasks if t.get("state") in ("review_required", "waiting_for_input", "needs_attention")]
        rest = [t for t in tasks if t.get("state") not in FINISHED and t not in waiting]
        parts = [(name, rows) for name, rows in (("Waiting for you", [line(t) for t in waiting]),
                                                 ("Tasks", [line(t) for t in rest]), ("Agents", cards)) if rows]
        if not parts:
            return "Nothing is running. Ask me to give a coding agent a task."
        return "\n\n".join(f"{name}:\n" + "\n".join(f"- {r}" for r in rows[:15]) for name, rows in parts)

    # Signing in proves who is typing: the code goes to the account's own email.

    def _login(self, email: str, me: str) -> str:
        email = email.lower()
        if not re.match(r"^\S+@\S+\.\S+$", email):
            return "Usage: /memro login you@example.com"
        self._client(self._base_url())._json("POST", "/auth/login", json_body={"email": email}, auth=False)
        state = _read(self._file())
        state["pending"] = {"email": email, "person": me}
        _write(self._file(), state)
        return f"I sent a sign-in code to {email}. Reply with /memro code 123456"

    def _code(self, code: str, me: str) -> str:
        pending = _read(self._file()).get("pending") or {}
        if pending.get("person") != me:
            return "Start with /memro login you@example.com"
        if not re.match(r"^\w{4,12}$", code):
            return "Usage: /memro code 123456"
        token = self._client(self._base_url())._json(
            "POST", "/auth/verify", json_body={"email": pending["email"], "code": code}, auth=False)["token"]
        person, agent = self._as_person(token).whoami(), self._as_agent().whoami()
        if not person.get("user_id") or person["user_id"] != agent.get("user_id"):
            return "That is a different Memro account from the one Hermes uses, so nothing was changed."
        self._save_secret(PERSON_ENV, token)
        _write(self._file(), {"person": me})
        return "Signed in. You can now approve, request changes and answer from this chat, and only you can (for 7 days)."

    def _file(self) -> str:
        return os.path.join(self._home(), "memro", "person.json")

    def _base_url(self) -> Optional[str]:
        return self._get_secret("MEMRO_BASE_URL") or None

    def _as_agent(self) -> MemroClient:
        key = self._get_secret("MEMRO_API_KEY")
        if not key:
            raise ValueError("not set up yet: run `hermes memory setup memro`.")
        return self._client(self._base_url(), api_key=key, timeout=15)

    def _as_person(self, token: str) -> MemroClient:
        api = self._client(self._base_url(), timeout=15)
        api.api_key = token  # a person's session, sent the same way as a key
        return api

    @staticmethod
    def _get(api: MemroClient, path: str) -> Dict[str, Any]:
        return api._json("GET", path)
