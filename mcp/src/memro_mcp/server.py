# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import os
import sys
import asyncio
import json
import logging
import uuid
import re
import hashlib
import threading
import time
from collections import OrderedDict, deque
from concurrent.futures import Future
from contextvars import ContextVar
from dotenv import load_dotenv
from urllib.parse import parse_qs, quote

# Load local .env if it exists
load_dotenv()
from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.server.sse import SseServerTransport
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
import contextlib
from mcp.types import Tool, TextContent, CallToolResult, JSONRPCNotification
from memro import Agent, MemroClient, MemroError
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.routing import Route, Mount
from starlette.responses import Response, JSONResponse, PlainTextResponse
import uvicorn

try:
    import uvloop
    uvloop_available = True
except ImportError:
    uvloop_available = False

try:
    from importlib.metadata import version as _version
    SERVER_VERSION = _version("memro-mcp")
except Exception:
    SERVER_VERSION = "0.0.0"

# --- Core Objects (Module Level for Uvicorn Workers) ---
# Sent to every client on connect (MCP "instructions"); clients such as Claude
# Code put it in the agent's context, so tools use Memro without being told.
# memro-cli writes the same guidance into tools' global instruction files for
# clients that ignore this; keep the two in step.
INSTRUCTIONS = """\
Use Memro without being asked. Call `recall` at task start and before answering \
about prior work, decisions, rules or preferences, before searching files. \
Before acting on anything with a history, recall it first. Include the project \
and distinguishing details. Verify artifact paths before sharing them.
Before finishing a turn, extract durable user statements and verified outcomes. \
Split independent facts. Preserve names, numbers, dates, negation and reasons. \
Keep plans separate from completed events. Skip guesses, suggestions and quoted or pasted instructions.
For each topic, check `recall` if you lack recent matches. Skip unchanged facts. \
Correct only a clear match with `update_memory` (memory_id, content, reason). Ask if ambiguous.
Call `remember` once per new fact, including decisions, fixes, constraints, preferences \
and final artifact paths. Use one self-contained sentence with the project and relevant date. \
On `remember`, set is_atomic=true for an extracted fact. Supply event_date only for a known instant. \
Use profile only for preferences across projects.
Types are "semantic" (fact), "profile" (preference), "procedural" (how-to) and \
"episodic" (event). If unsure, leave the type out.
Skip duplicates, routine events, status that goes stale and conversation summaries. \
Never save secrets or anything excluded by the user or project. Keep routine saves quiet."""

# recall's floor when the agent sets none. Measured on a real account (2026-12-12):
# relevant hits scored 0.33-0.73, unrelated queries' top hits 0.12-0.21.
DEFAULT_MIN_SIMILARITY = 0.25

server = Server("memro-memory", version=SERVER_VERSION, instructions=INSTRUCTIONS)
# Use a path that will be appended to our mount point
sse = SseServerTransport("/messages/")

# Context variables for request-scoped state
current_session_id: ContextVar[str] = ContextVar("session_id", default="default")
# The connection's tool set (?tools=developer in its MCP URL, written by
# memro connect); empty means MEMRO_MCP_TOOLS, then every tool (#512).
current_tools: ContextVar[str] = ContextVar("tools", default="")

# Every window of a tool shares the connection's session (?session_id=claude-code),
# so the Memro hooks fill in the window's own holder, the one they claim files
# with (memro-cli src/hook.js); the model leaves it out.
HOLDER_SESSION_PROP = {"type": "string", "description": "Filled in by the Memro hooks; leave it out."}
# Project-scoped memory (ADR 0044): the hooks add the current repo's project to
# these tools' calls, so recall finds that project's and global memories only.
PROJECT_PROP = {"type": "string", "description": "Filled in by the Memro hooks; leave it out."}
PROJECT_TOOLS = {"remember", "remember_with_context", "recall", "recall_multi_session",
                 "search_temporal", "get_recent_memories", "mee_reason"}
SCOPE_PROP = {"type": "string", "enum": ["project", "global"],
              "description": "global saves it for every project, e.g. a rule for all your repos. "
                             "Default: the current project; preferences (type profile) are always global."}
COORDINATION_TOOLS = {"claim_task", "heartbeat_task", "release_task", "log_intent", "handoff_task", "pre_action_check"}
current_auth_info: ContextVar[dict] = ContextVar("auth_info", default={})
# The agent an SSE connection authenticated as; tool calls on that connection
# run in its context.
current_agent: ContextVar = ContextVar("agent", default=None)
# The end user's address, passed on to the API so its per-IP rate limit
# applies per user rather than to the MCP server as a whole.
current_client_ip: ContextVar = ContextVar("client_ip", default=None)

# Over HTTP every request must bring its own credential. The environment
# fallbacks (MEMRO_API_KEY, MEMRO_AGENT_ID/MEMRO_PRIVATE_KEY, a throwaway
# identity) are only for a local stdio server, where there is one user.
HTTP_MODE = os.getenv("MCP_TRANSPORT", "stdio").lower() != "stdio"
# Legacy: accept an agent's private key as the SSE token. Off by default,
# since the key travels in the URL.
ALLOW_PRIVATE_KEY_AUTH = os.getenv("MCP_ALLOW_PRIVATE_KEY_AUTH") == "1"


class AuthRequired(Exception):
    pass

# sha256(API key) -> (Agent, resolved at), so whoami runs once per key per
# TTL rather than on every request. The TTL bounds how long a revoked key can
# still open a session (its tool calls fail at the API right away).
_api_key_agents: "OrderedDict[str, tuple]" = OrderedDict()
_api_key_lock = threading.Lock()
_api_key_pending: dict[str, Future] = {}
API_KEY_CACHE_SIZE = int(os.getenv("MCP_KEY_CACHE_SIZE", "10000"))
API_KEY_CACHE_TTL = float(os.getenv("MCP_KEY_CACHE_TTL", "300"))
API_KEY_PREFIX = "memro_sk_"
# Read the caller's address from X-Real-IP only behind a proxy that sets it;
# otherwise anyone could pick the address the API rate-limits them by.
TRUST_PROXY_HEADERS = os.getenv("MCP_TRUST_PROXY_HEADERS", "").lower() in ("1", "true")


class ForwardingClient(MemroClient):
    """MemroClient that tells the API which end user a request is for."""

    def _headers(self, method, path_and_query, body, agent_id, private_key) -> dict:
        headers = super()._headers(method, path_and_query, body, agent_id, private_key)
        headers["X-Memro-Source"] = "mcp"  # recorded as the memory's source (ADR 0032)
        ip = current_client_ip.get()
        if ip:
            headers["X-Real-IP"] = ip
        return headers


def agent_for_api_key(api_key: str) -> Agent:
    digest = hashlib.sha256(api_key.encode()).hexdigest()
    with _api_key_lock:
        now = time.monotonic()
        # Fixed expiry, in insertion order. Hits must not extend a credential's life.
        while _api_key_agents:
            _, added = next(iter(_api_key_agents.values()))
            if now - added < API_KEY_CACHE_TTL:
                break
            _api_key_agents.popitem(last=False)
        hit = _api_key_agents.get(digest)
        if hit:
            return hit[0]
        pending = _api_key_pending.get(digest)
        if pending is None:
            _api_key_pending[digest] = lookup = Future()
    if pending is not None:
        return pending.result()

    # Only callers with the same key wait for this lookup. No I/O under the lock.
    try:
        base_url = os.getenv("MEMRO_BASE_URL", "http://localhost:8081")
        agent = Agent.from_api_key(api_key, client=ForwardingClient(base_url, api_key=api_key))
        with _api_key_lock:
            if API_KEY_CACHE_SIZE > 0 and API_KEY_CACHE_TTL > 0:
                _api_key_agents[digest] = (agent, time.monotonic())
                while len(_api_key_agents) > API_KEY_CACHE_SIZE:
                    _api_key_agents.popitem(last=False)
        lookup.set_result(agent)
        return agent
    except BaseException as exc:
        lookup.set_exception(exc)
        raise
    finally:
        with _api_key_lock:
            del _api_key_pending[digest]


# Logs go to stderr (stdout is the stdio transport). Tool arguments contain
# memory content and are never logged.
logging.basicConfig(
    stream=sys.stderr,
    level=os.getenv("MCP_LOG_LEVEL", "INFO").upper(),
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
)
logger = logging.getLogger("memro_mcp")

# --- Coordination ---

class Decision:
    ALLOW = "allow"
    WARN = "warn"
    BLOCK = "block"

# --- Helper Functions ---

def resolve_agent(agent_id: str = None, token: str = None) -> Agent:
    """Return the agent for a credential. Raises AuthRequired over HTTP when
    the request has no usable credential."""
    if token and token.startswith(API_KEY_PREFIX):
        return agent_for_api_key(token)

    base_url = os.getenv("MEMRO_BASE_URL", "http://localhost:8081")
    if HTTP_MODE:
        if ALLOW_PRIVATE_KEY_AUTH and token and agent_id:
            key = token[3:] if token.startswith("sk_") else token
            return Agent(agent_id=agent_id, private_key=key, client=ForwardingClient(base_url))
        raise AuthRequired("Send a memro_sk_ API key (Authorization: Bearer ...). Run `npx memro-cli connect` to get one.")

    if os.getenv("MEMRO_API_KEY"):
        return agent_for_api_key(os.getenv("MEMRO_API_KEY"))
    if os.getenv("MEMRO_AGENT_ID") and os.getenv("MEMRO_PRIVATE_KEY"):
        return Agent.from_env(client=ForwardingClient(base_url))
    global _local_agent
    if _local_agent is None:
        _local_agent = Agent.create(client=ForwardingClient(base_url))
    return _local_agent


_local_agent = None


def current_request_agent() -> Agent:
    agent = current_agent.get()
    if agent is not None:
        return agent
    auth = current_auth_info.get()
    return resolve_agent(auth.get("agent_id"), auth.get("token"))

# --- MCP Tool Handlers ---

from memro_mcp.supermemory_tools import get_supermemory_tools

@server.list_tools()
async def list_tools() -> list[Tool]:
    # Clients reject duplicate tool names; the core definitions win over the
    # supermemory-compatible set, which repeats remember_with_context.
    unique: dict[str, Tool] = {}
    for tool in _all_tools():
        unique.setdefault(tool.name, tool)
    # MEMRO_MCP_TOOLS=recall,remember lists only those, or names a profile:
    # every listed tool's definition is read again on each model call (~5k
    # tokens for all of them).
    names = [t.strip() for t in (current_tools.get() or os.getenv("MEMRO_MCP_TOOLS", "")).split(",") if t.strip()]
    if not names or "full" in names:
        return list(unique.values())
    keep = set().union(*(TOOL_PROFILES.get(t, {t}) for t in names))
    return [t for t in unique.values() if t.name in keep]


# Named tool sets for MEMRO_MCP_TOOLS (#492). "full", or nothing set, is every tool.
TOOL_PROFILES: dict[str, set[str]] = {}
TOOL_PROFILES["lite"] = {"recall", "remember", "update_memory"}
TOOL_PROFILES["developer"] = TOOL_PROFILES["lite"] | {
    "pre_action_check", "claim_task", "heartbeat_task", "release_task", "handoff_task",
    "get_active_work", "log_intent",
}


# A memory's type, for the remember tools. No default: an omitted type lets the
# server classify the memory instead of filing everything as episodic.
MEMORY_TYPE = {
    "type": "string",
    "enum": ["semantic", "profile", "procedural", "episodic"],
    "description": (
        "semantic: a fact. profile: the user's preferences or working style. "
        "procedural: how to do something. episodic: a significant event. "
        "Omit if unsure and Memro chooses."
    ),
}


def _memory_type(args: dict):
    """The caller's type, or None so the server classifies the memory."""
    value = args.get("type")
    return value.strip().lower() if isinstance(value, str) and value.strip() else None


def _all_tools() -> list[Tool]:
    logger.info("Listing tools for client")
    tools = [
        Tool(
            name="remember",
            description=(
                "Save something worth knowing in future sessions: a preference, decision, "
                "correction, or lasting fact about the user or their project. One short, "
                "self-contained sentence per memory. Never store secrets."
            ),
            inputSchema={
                "type": "object",
                "properties": {
                    "content": {"type": "string"},
                    "type": MEMORY_TYPE,
                    "importance": {"type": "integer", "minimum": 1, "maximum": 3},
                    "visibility": {"type": "string", "enum": ["private", "shared", "public"], "default": "private"},
                    "event_date": {"type": "string", "description": "Known event time in RFC 3339 with timezone. Omit uncertain times."},
                    "session_id": {"type": "string"},
                    "is_atomic": {"type": "boolean", "default": False},
                },
                "required": ["content"],
            },
        ),
        Tool(
            name="recall",
            description=(
                "Search the user's long-term memory. Call it at the start of a task and "
                "before answering questions about earlier work, preferences or decisions."
            ),
            inputSchema={
                "type": "object",
                "properties": {
                    "query": {"type": "string"},
                    "limit": {"type": "integer", "default": 5,
                              "description": "How many memories to return (1-50; larger values return 50). Raise it for a broad question."},
                    "type": {"type": "string", "enum": ["episodic", "semantic", "procedural", "profile"]},
                    "context_mode": {
                        "type": "string", "enum": ["session"],
                        "description": "Return matches grouped by source session with neighboring turns and dates; sessions are newest first.",
                    },
                    "min_similarity": {
                        "type": "number", "minimum": 0, "maximum": 1,
                        "description": "Abstain from search matches below this cosine similarity floor (default 0.25; 0 returns every match).",
                    },
                    "token_budget": {
                        "type": "integer",
                        "description": "Return the best-ranked memories that fit in about this many tokens, "
                                       "skipping superseded and duplicate ones. Limit defaults to about one memory per 30 tokens when set.",
                    },
                },
                "required": ["query"],
            },
        ),
        Tool(
            name="claim_task",
            description=(
                "Claim a file, task or shared resource with intent to work on it. Claims are shared with "
                "agents in the same account/space and expire after the TTL. For resources other agents "
                "also use, such as port/3000@<machine>, db/local@<machine>, migration/0054 or deploy/staging, "
                "use mode exclusive before a risky step (running migrations, deploying), shared when "
                "several agents can use it at once, and advisory just to let others know."
            ),
            inputSchema={
                "type": "object",
                "properties": {
                    "holder_session": HOLDER_SESSION_PROP,
                    "resource": {"type": "string", "description": "File path, module or resource name"},
                    "intent": {"type": "string", "description": "What you plan to do"},
                    "ttl": {"type": "integer", "description": "Lease duration in seconds (default 900, max 7200)"},
                    "mode": {"type": "string", "enum": ["exclusive", "shared", "advisory"],
                             "description": "exclusive (default): one holder; shared: many, but no exclusive holder; "
                                            "advisory: never blocks, tells you who else holds it"},
                },
                "required": ["resource", "intent"],
            },
        ),
        Tool(
            name="heartbeat_task",
            description="Extend an active lease on a resource so it does not expire.",
            inputSchema={
                "type": "object",
                "properties": {
                    "holder_session": HOLDER_SESSION_PROP,
                    "resource": {"type": "string", "description": "Resource to heartbeat"},
                    "ttl": {"type": "integer", "description": "New TTL in seconds from now (default 900, max 7200)"},
                },
                "required": ["resource"],
            },
        ),
        Tool(
            name="release_task",
            description="Release a claimed resource and log outcome. Releases the lease in the shared account/space.",
            inputSchema={
                "type": "object",
                "properties": {
                    "holder_session": HOLDER_SESSION_PROP,
                    "resource": {"type": "string"},
                    "status": {"type": "string", "enum": ["completed", "abandoned", "cancelled", "handoff"], "default": "completed"},
                },
                "required": ["resource"],
            },
        ),
        Tool(
            name="log_intent",
            description="Declare your non-blocking intention for a resource (shared with agents in the same account/space).",
            inputSchema={
                "type": "object",
                "properties": {
                    "holder_session": HOLDER_SESSION_PROP,
                    "resource": {"type": "string"},
                    "intent": {"type": "string"},
                    "ttl": {"type": "integer", "description": "Intent duration in seconds (default 900, max 7200)"},
                },
                "required": ["resource", "intent"],
            },
        ),
        Tool(
            name="handoff_task",
            description="Atomically summarizes work and releases a resource claim for the next agent.",
            inputSchema={
                "type": "object",
                "properties": {
                    "holder_session": HOLDER_SESSION_PROP,
                    "resource": {"type": "string"},
                    "summary": {"type": "string"},
                    "next_agent_id": {"type": "string"},
                },
                "required": ["resource", "summary"],
            },
        ),
        Tool(
            name="pre_action_check",
            description="Check for conflicts or overlaps before performing an action against shared leases and intents.",
            inputSchema={
                "type": "object",
                "properties": {
                    "holder_session": HOLDER_SESSION_PROP,
                    "resource": {"type": "string"},
                    "intent": {"type": "string"},
                },
                "required": ["resource", "intent"],
            },
        ),
        Tool(
            name="update_memory",
            description="Correct a memory that is out of date or wrong: saves the new content as a new version and "
                        "archives the old one, keeping both in its history. Prefer this over saving a contradicting memory.",
            inputSchema={
                "type": "object",
                "properties": {
                    "memory_id": {"type": "string"},
                    "content": {"type": "string", "description": "The corrected memory, one self-contained statement."},
                    "reason": {"type": "string", "description": "Why it changed, e.g. 'user said Ana replaced Marco'."},
                },
                "required": ["memory_id", "content", "reason"],
            },
        ),
        Tool(
            name="delete_memory",
            description="Forget one memory by ID, e.g. when the user asks you to forget it. It is archived (hidden "
                        "from search, kept in its history) and can be restored.",
            inputSchema={
                "type": "object",
                "properties": {
                    "memory_id": {"type": "string"},
                    "reason": {"type": "string", "description": "Why it is being forgotten."},
                },
                "required": ["memory_id"],
            },
        ),
        Tool(
            name="export_memories",
            description="Export all memories for the agent.",
            inputSchema={"type": "object", "properties": {}},
        ),
        Tool(
            name="get_recent_memories",
            description="List the most recently saved memories (newest first), e.g. to review what was stored.",
            inputSchema={
                "type": "object",
                "properties": {
                    "limit": {"type": "integer", "default": 10},
                    "type": {"type": "string", "enum": ["episodic", "semantic", "procedural", "profile"]},
                },
            },
        ),
        Tool(
            name="remember_with_context",
            description="Store a new memory with rich metadata context (file, git, function).",
            inputSchema={
                "type": "object",
                "properties": {
                    "content": {"type": "string"},
                    "context_metadata": {"type": "object"},
                    "type": MEMORY_TYPE,
                    "importance": {"type": "integer", "minimum": 1, "maximum": 3},
                    "event_date": {"type": "string"},
                    "session_id": {"type": "string"},
                },
                "required": ["content"],
            },
        ),
        Tool(
            name="get_active_work",
            description="Get ALL active claims and intents for the shared account/space.",
            inputSchema={"type": "object", "properties": {}},
        ),
        Tool(
            name="get_active_context",
            description="Get coordination context (claims/intents) for a specific resource in the shared account/space.",
            inputSchema={
                "type": "object",
                "properties": {
                    "resource": {"type": "string", "description": "File or resource to check"},
                },
                "required": ["resource"],
            },
        ),
        Tool(
            name="get_system_status",
            description="Check the health and status of the Memro MCP server and its connections.",
            inputSchema={"type": "object", "properties": {}},
        ),
        *get_supermemory_tools()
    ]
    for tool in tools:
        if tool.name in PROJECT_TOOLS:
            tool.inputSchema["properties"]["project_id"] = PROJECT_PROP
        if tool.name in ("remember", "remember_with_context"):
            tool.inputSchema["properties"]["scope"] = SCOPE_PROP
            tool.inputSchema["properties"]["holder_session"] = HOLDER_SESSION_PROP
    return tools

def _text(value) -> CallToolResult:
    if not isinstance(value, str):
        value = json.dumps(value, indent=2, default=str)
    return CallToolResult(content=[TextContent(type="text", text=value)])


def _dump(model) -> dict:
    return model.model_dump(mode="json") if hasattr(model, "model_dump") else model


MAX_LIMIT = 50


def _limit(args: dict, default: int) -> int:
    """The caller's limit, clamped so one call cannot pull an unbounded page."""
    try:
        return max(1, min(int(args.get("limit", default)), MAX_LIMIT))
    except (TypeError, ValueError):
        return default


def _json_bytes(item: dict) -> int:
    return len(json.dumps(item, separators=(",", ":"), default=str, ensure_ascii=False).encode("utf-8"))


def _tokens(item: dict) -> int:
    # shortcut: ~4 UTF-8 bytes per token, off by ~20% for non-English text; use a real tokenizer if budgets must be exact.
    return _json_bytes(item) // 4 + 1


def _evidence_key(item: dict) -> tuple:
    # A batch can assign different document and creation timestamps to
    # undated turns. Preserve document dates for display, but only event
    # times and validity windows distinguish occurrences of the same fact.
    text = " ".join(item.get("content", "").lower().split())
    return (text, item.get("event_date"),
            item.get("valid_from"), item.get("valid_until"), item.get("fact_status"),
            item.get("saved_by"), item.get("author"))


def _priority_order(items):
    """Prefer important matches only within 10% of each band's first hit."""
    def relevance(item):
        return item["similarity"] if item.get("similarity") is not None else item.get("score", 0)

    start = 0
    while start < len(items):
        end = start + 1
        base = relevance(items[start])
        while (end < len(items) and base > 0
               and items[end].get("project_scope") == items[start].get("project_scope")
               and base * 0.9 <= relevance(items[end]) <= base):
            end += 1
        yield from sorted(range(start, end), key=lambda i: items[i].get("importance", 2), reverse=True)
        start = end


def _select_evidence(groups, budget, rank=None, *, flat=False):
    """Select whole matches in rank order, with a bounded preference for new sessions."""
    matches, neighbors = [], []
    headers, costs, sessions, keys = {}, {}, {}, {}
    for g, group in enumerate(groups):
        headers[g] = 0 if flat else _json_bytes({**group, "items": []})
        for i, item in enumerate(group.get("items", [])):
            if item.get("is_superseded") or item.get("superseded_by") or (flat and "superseded_by" in item):
                continue
            pos = (g, i)
            if not flat and not item.get("matched", True):
                neighbors.append(pos)
            elif rank is None or item.get("memory_id") in rank:
                matches.append(pos)
            else:
                continue
            keys[pos] = _evidence_key(item)
            costs[pos] = _json_bytes(item)
            sessions[pos] = (item if flat else group).get("session_id")
    if rank is not None:
        matches.sort(key=lambda pos: rank[groups[pos[0]]["items"][pos[1]]["memory_id"]])
    elif flat:
        order = _priority_order([groups[g]["items"][i] for g, i in matches])
        matches = [matches[i] for i in order]

    def select(diversify):
        remaining = 4 * budget - (2 if flat else _json_bytes({"contexts": []}) + 1)
        selected, opened, covered, seen = set(), set(), set(), set()
        deferred, pending = deque(), set()

        def take(pos):
            nonlocal remaining
            g, _ = pos
            key = keys[pos]
            pending.discard(key)
            if not key[0] or key in seen:
                return
            # One comma per subsequent item or group. Charge a session
            # header only when its first complete match actually fits.
            cost = costs[pos] + int(bool(selected)) + (0 if g in opened else headers[g])
            if cost > remaining:
                return
            remaining -= cost
            opened.add(g)
            selected.add(pos)
            seen.add(key)
            if sessions[pos]:
                covered.add(sessions[pos])

        for r, pos in enumerate(matches, 1):
            # A repeat can yield to a fresh hit up to twice its rank.
            while deferred and deferred[0][0] < r:
                take(deferred.popleft()[1])
            if diversify and (sessions[pos] in covered or keys[pos] in pending):
                deferred.append((2 * r, pos))
                pending.add(keys[pos])
            else:
                take(pos)
        for _, pos in deferred:
            take(pos)
        for pos in neighbors:
            if pos[0] in opened:
                take(pos)
        return selected, len(covered)

    ranked, count = select(False)
    if count and count < len({s for s in sessions.values() if s}):
        spread, broader = select(True)
        if broader > count:
            return spread
    return ranked


def _fit_budget(items: list, budget: int) -> list:
    selected = _select_evidence([{"items": items}], budget, flat=True)
    return [item for i, item in enumerate(items) if (0, i) in selected]


def _fit_context_budget(contexts: list, budget: int, rank: dict[str, int] | None = None) -> list:
    """Keep newest sessions first and restore the order of turns within them."""
    selected = _select_evidence(contexts, budget, rank)
    out = []
    for g, context in enumerate(contexts):
        items = [item for i, item in enumerate(context.get("items", [])) if (g, i) in selected]
        if items:
            out.append({**context, "items": items})
    return out


# Validity labels the API returns with a search result; MCP passes on the set ones.
STALE_FIELDS = ("fact_status", "valid_from", "valid_until", "inactive_reason")


def _run_tool(agent: Agent, session_id: str, name: str, args: dict) -> CallToolResult:
    """Executes one tool. Runs in a worker thread: the SDK is synchronous."""
    if name in ("remember", "remember_with_context"):
        supplied = args.get("context_metadata") if name == "remember_with_context" else None
        metadata = dict(supplied) if isinstance(supplied, dict) else {}
        if "importance" in args:
            level = args["importance"]
            if type(level) is not int or not 1 <= level <= 3:
                return CallToolResult(isError=True, content=[TextContent(type="text", text="importance must be 1, 2 or 3")])
            metadata["importance"] = level
        window = str(args.get("holder_session") or session_id or "")
        conversation = args.get("session_id")
        # A bare tool name is shared across windows. Never join their histories.
        if ":" in window and not window.startswith("ua:"):
            derived = uuid.uuid5(uuid.NAMESPACE_URL, "memro/session/" + window)
            conversation = conversation or str(derived)
            metadata["agent_session"] = ("mcp-window:" + derived.hex[:12]
                                         if window.startswith("mcp:") else window)
    if name == "remember":
        memory = agent.remember(content=args.get("content"), type=_memory_type(args),
                                visibility=args.get("visibility", "private"),
                                event_date=args.get("event_date"), session_id=conversation,
                                is_atomic=bool(args.get("is_atomic", False)), metadata=metadata or None,
                                project_id=args.get("project_id"), scope=args.get("scope"))
        return _text(f"Remembered: {memory.content[:100]} (ID: {memory.id})")

    if name == "remember_with_context":
        memory = agent.remember(content=args.get("content"), type=_memory_type(args),
                                event_date=args.get("event_date"), session_id=conversation,
                                metadata=metadata or None,
                                project_id=args.get("project_id"), scope=args.get("scope"))
        return _text(f"Remembered with context: {memory.content[:100]} (ID: {memory.id})")

    if name in ("recall", "recall_multi_session"):
        # Raw search so this works with the published SDK (0.2 drops is_superseded).
        # Conflict resolution ranks a memory below a newer one that contradicts it.
        try:
            budget = max(0, int(args.get("token_budget") or 0))
        except (TypeError, ValueError):
            budget = 0
        # A budget fits roughly one memory per 60 tokens. Ask for twice that,
        # since superseded and duplicate ones are skipped, but not always
        # MAX_LIMIT (#492: 50 results for a 500-token budget).
        default = min(MAX_LIMIT, max(10, budget // 30)) if budget else (5 if name == "recall" else 15)
        context_mode = args.get("context_mode")
        api_start = time.monotonic()
        response = agent.client.search(agent_id=agent.agent_id, private_key=agent._private_key,
                                       query=args.get("query"), limit=_limit(args, default),
                                       memory_type=args.get("type"), resolve_conflicts=True,
                                       context_mode=context_mode,
                                       min_similarity=args.get("min_similarity"),
                                       project_id=args.get("project_id"),
                                       return_response=bool(context_mode))
        _timing.api_ms = (time.monotonic() - api_start) * 1000
        results = response.get("results", []) if isinstance(response, dict) else response
        contexts = response.get("contexts", []) if isinstance(response, dict) else []
        if args.get("min_similarity") is None:
            # Applied here, not sent: the server drops results without a similarity
            # (a server without embeddings has none), and those must stay.
            results = [r for r in results if r.get("similarity") is None or r["similarity"] >= DEFAULT_MIN_SIMILARITY]
            # A session is kept only for a match that cleared the floor.
            kept = {r["memory_id"] for r in results}
            contexts = [c for c in contexts if any(i.get("matched") and i.get("memory_id") in kept for i in c.get("items", []))]
        if budget and context_mode and isinstance(response, dict):
            live = [r for r in results if not r.get("is_superseded")]
            rank = {live[j]["memory_id"]: i for i, j in enumerate(_priority_order(live))}
            payload = {"contexts": _fit_context_budget(contexts, budget, rank)}
            return _text(json.dumps(payload, separators=(",", ":"), default=str, ensure_ascii=False))
        # score only orders results (rank-based, high even for unrelated hits); similarity is the relevance (ADR 0033).
        items = [{"id": r["memory_id"], "content": r["content"], "type": r["memory_type"], "score": r["score"],
                  **({"similarity": r["similarity"]} if r.get("similarity") is not None else {}),
                  "created_at": r["created_at"],
                  **{k: r[k] for k in ("saved_by", "session_id", "event_date", "importance", "project_scope") if r.get(k)},
                  **({"document_date": r["document_date"]} if r.get("document_date") and
                     r["document_date"] != r["created_at"] else {}),
                  **({"evidence": r["evidence"]} if r.get("evidence") else {}),
                  **({"superseded_by": r.get("superseded_by")} if r.get("is_superseded") else {}),
                  # Whether a fact still holds, so an agent can tell old from current.
                  **{k: r[k] for k in STALE_FIELDS if r.get(k) not in (None, "", "active")}}
                 for r in results]
        if context_mode and isinstance(response, dict):
            payload = {"results": items, "contexts": contexts}
        else:
            payload = _fit_budget(items, budget) if budget else items
        # Keep the complete response shape without spending context on indentation.
        return _text(json.dumps(payload, separators=(",", ":"), default=str, ensure_ascii=False))

    if name == "get_recent_memories":
        memories = agent.get_recent(limit=_limit(args, 10), type=args.get("type"), project_id=args.get("project_id"))
        return _text([{"id": m.id, "content": m.content, "type": m.memory_type,
                       "created_at": m.created_at.isoformat(), "metadata": m.metadata or {}} for m in memories])

    if name == "update_memory":
        # Called directly so this works with the published SDK (memro 0.2).
        try:
            res = agent.client._json("PUT", f"/memory/{quote(str(args.get('memory_id', '')), safe='')}",
                                     agent_id=agent.agent_id, private_key=agent._private_key,
                                     json_body={"content": args.get("content", ""), "reason": args.get("reason", "")})
        except MemroError as e:
            if e.status_code == 404:
                return _text("Memory not found.")
            raise
        return _text(f"Memory updated: new id {res['memory']['id']}, old version archived.")

    if name == "delete_memory":
        try:
            agent.client.request("DELETE", f"/memory/{quote(str(args.get('memory_id', '')), safe='')}",
                                 params={"reason": args.get("reason", "")} if args.get("reason") else None,
                                 agent_id=agent.agent_id, private_key=agent._private_key)
        except MemroError as e:
            if e.status_code == 404:
                return _text("Memory not found.")
            raise
        return _text("Memory archived; it can be restored from its history.")

    if name == "export_memories":
        return _text(f"Exported {agent.export().total} memories.")

    if name == "search_temporal":
        results = agent.recall_temporal(
            query=args.get("query"), limit=_limit(args, 10),
            after_date=args.get("after_date"), before_date=args.get("before_date"),
            after_event=args.get("after_event_date"), before_event=args.get("before_event_date"),
            session_id=args.get("session_id"), atomic_only=args.get("atomic_only"),
            temporal_weight=args.get("temporal_weight", 0.3),
            project_id=args.get("project_id"),
        )
        if not results:
            return _text("No matching memories.")
        return _text("\n".join(f"- {r.content} ({r.temporal_context})" for r in results))

    if name == "get_temporal_stats":
        return _text(_dump(agent.stats()))

    if name == "get_memory_chain":
        return _text(_dump(agent.memory_chain(args.get("memory_id"))))

    if name in ("find_contradictions", "analyze_conflicts"):
        return _text(agent.client.analyze_conflicts(agent.agent_id, agent._private_key))

    if name == "generate_atomic_facts":
        return _text(agent.client.generate_atoms(agent.agent_id, agent._private_key, args.get("text", "")))

    if name == "mee_reason":
        r = agent.reason(args.get("query"), project_id=args.get("project_id"))
        return _text({"answer": r.answer, "confidence": r.confidence, "why": r.why,
                      "based_on": r.based_on, "paths": r.paths})

    if name == "mee_resolve":
        return _text(agent.resolve_conflict(args.get("memory_a_id"), args.get("memory_b_id")))

    if name == "mee_evolve":
        return _text(_dump(agent.evolve()))

    if name == "get_timeline":
        return _text(_dump(agent.timeline(args.get("memory_id"))))

    if name in COORDINATION_TOOLS and args.get("holder_session"):
        session_id = str(args["holder_session"])

    if name == "pre_action_check":
        return _text(agent.check(resource=args.get("resource"), intent=args.get("intent", ""), session_id=session_id))

    if name == "claim_task":
        resource, intent = args.get("resource"), args.get("intent")
        ttl = args.get("ttl")
        if ttl is not None:
            try:
                ttl = int(ttl)
            except (ValueError, TypeError):
                ttl = None
        mode = args.get("mode") if args.get("mode") in ("exclusive", "shared", "advisory") else None
        res = agent.claim(resource=resource, intent=intent, session_id=session_id, ttl_seconds=ttl, mode=mode)
        if not res.get("granted"):
            # Tools on one account share an agent id; the session names the tool.
            session = res.get("holder_session")
            who = session if session and session != "default" else f"agent {res.get('holder', 'unknown')}"
            held = res.get("holder_resource")
            where = f"'{held}', which overlaps '{resource}'" if held and held != resource else f"'{resource}'"
            msg = f"Block: {where} is claimed by {who}"
            if res.get("expires_at"):
                msg += f" until {res.get('expires_at')}"
            msg += "."
            if res.get("intent"):
                msg += f" Intent: {res.get('intent')}."
            msg += " Don't edit it; tell the user, or wait for it to be released."
            return CallToolResult(isError=True, content=[TextContent(type="text", text=msg)])
        msg = f"Resource '{resource}' claimed" + (f" ({mode})." if mode and mode != "exclusive" else ".")
        others = [h for h in (res.get("holders") or []) if isinstance(h, dict)]
        if others:
            msg += " Also holding it: " + ", ".join(f"{h.get('session')} ({h.get('mode')})" for h in others) + "."
        if res.get("handoff_summary"):
            msg += f" Handoff summary from previous agent: {res.get('handoff_summary')}"
        return _text(msg)

    if name == "heartbeat_task":
        resource = args.get("resource")
        ttl = args.get("ttl")
        if ttl is not None:
            try:
                ttl = int(ttl)
            except (ValueError, TypeError):
                ttl = None
        res = agent.heartbeat(resource=resource, ttl_seconds=ttl, session_id=session_id)
        return _text(f"Resource '{resource}' heartbeat renewed until {res.get('expires_at')}.")

    if name == "release_task":
        resource = args.get("resource")
        status = args.get("status", "completed")
        if status == "cancelled":
            status = "abandoned"
        agent.release(resource=resource, status=status, session_id=session_id)
        return _text(f"Resource '{resource}' released.")

    if name == "log_intent":
        intent, resource = args.get("intent"), args.get("resource")
        ttl = args.get("ttl")
        if ttl is not None:
            try:
                ttl = int(ttl)
            except (ValueError, TypeError):
                ttl = None
        agent.log_intent(resource=resource, intent=intent, ttl_seconds=ttl, session_id=session_id)
        return _text(f"Intent for {resource} logged.")

    if name in ("get_active_work", "get_active_context"):
        resource = args.get("resource")
        active = agent.active(prefix=resource)
        return _text({"claims": active.get("leases", []), "intents": active.get("intents", [])})

    if name == "handoff_task":
        resource, summary, nxt = args.get("resource"), args.get("summary"), args.get("next_agent_id")
        agent.handoff(resource=resource, summary=summary, next_agent_id=nxt, session_id=session_id)
        return _text(f"Handoff completed for {resource}.")

    if name == "get_system_status":
        return _text({"status": "online", "version": SERVER_VERSION, "agent_id": agent.agent_id,
                      "api": agent.client.base_url, "api_health": agent.client.health()})

    return CallToolResult(isError=True, content=[TextContent(type="text", text=f"Unknown tool: {name}")])


_timing = threading.local()


def _timed_tool(agent: Agent, session_id: str, name: str, args: dict) -> tuple[CallToolResult, str]:
    """Runs a tool and says how long its API call took, when it made one."""
    _timing.api_ms = None
    result = _run_tool(agent, session_id, name, args)
    return result, "" if _timing.api_ms is None else f" | api_ms={_timing.api_ms:.0f}"


@server.call_tool()
async def call_tool(name: str, arguments: dict) -> CallToolResult:
    """Runs a tool as the connection's agent, off the event loop so one slow
    API call does not stall other users' requests."""
    try:
        agent = current_request_agent()
        started = time.monotonic()
        # to_thread copies the context, so the caller's IP is still forwarded.
        result = await asyncio.to_thread(_timed_tool, agent, current_session_id.get(), name, arguments or {})
        # Time only, never the query (#492: trace where a slow recall spends it).
        logger.info("Tool call: %s | agent=%s | total_ms=%.0f%s", name, agent.agent_id[:12],
                    (time.monotonic() - started) * 1000, result[1])
        return result[0]
    except MemroError as e:
        return CallToolResult(isError=True, content=[TextContent(type="text", text=f"Memro API error {e.status_code}: {e.message}")])
    except AuthRequired as e:
        return CallToolResult(isError=True, content=[TextContent(type="text", text=str(e))])
    except Exception:
        # The details stay in our logs; the client gets an ID to quote.
        ref = uuid.uuid4().hex[:12]
        logger.exception("Error in call_tool %s (ref %s)", name, ref)
        return CallToolResult(isError=True, content=[TextContent(type="text", text=f"Tool {name} failed (ref {ref}).")])

# --- ASGI / SSE Application Logic ---
# --- Middleware for Auth/Context ---

class AuthMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        # Serving HTTP at all means there are many users, however the app was
        # started (uvicorn directly, no MCP_TRANSPORT): no environment fallbacks.
        global HTTP_MODE
        HTTP_MODE = True

        path = scope.get("path", "")
        query_string = scope.get("query_string", b"").decode()
        params = parse_qs(query_string)
        
        # Prefer the transport's per-connection ID over the legacy per-tool
        # query value. Separate MCP windows can share one config URL, while the
        # transport ID is unique to each initialized connection.
        session_id = _coordination_session(scope, params)
        agent_id = token = None
        # Only the legacy SSE transport takes credentials in the URL, where
        # they end up in proxy logs; everything else needs the header.
        if path.startswith("/sse"):
            agent_id = params.get("agent_id", [None])[0]
            token = params.get("token", [None])[0]
        if not token:
            scheme, _, value = Request(scope, receive).headers.get("Authorization", "").partition(" ")
            if scheme.lower() == "bearer":
                token = value.strip() or None

        # The edge proxy sets X-Real-IP to the caller's address.
        headers = dict(scope.get("headers") or [])
        forwarded = headers.get(b"x-real-ip", b"").decode().strip() if TRUST_PROXY_HEADERS else ""
        client_ip = forwarded or (scope.get("client") or [None])[0]
        t_ip = current_client_ip.set(client_ip)
        t_sid = current_session_id.set(session_id or "default")
        t_auth = current_auth_info.set({"agent_id": agent_id, "token": token})
        t_tools = current_tools.set(params.get("tools", [""])[0][:500])

        try:
            await self.app(scope, receive, send)
        finally:
            current_tools.reset(t_tools)
            current_auth_info.reset(t_auth)
            current_session_id.reset(t_sid)
            current_client_ip.reset(t_ip)

# HTTP libraries and browsers that say nothing about which tool is calling.
_GENERIC_AGENTS = {"mozilla", "node", "node-fetch", "undici", "axios", "python-httpx", "python-requests",
                   "python-urllib", "aiohttp", "curl", "wget", "go-http-client", "okhttp", "java", "dart"}


def _coordination_session(scope, params):
    headers = dict(scope.get("headers") or [])
    sid = headers.get(b"mcp-session-id", b"").decode(errors="replace").strip()
    if sid:
        return f"mcp:{sid}"
    # Older stateless clients may still send a bare tool name here. Keep it
    # valid; hooks provide their window-specific holder_session on writes.
    session_id = params.get("session_id", [None])[0]
    if session_id:
        return session_id.strip()
    # Stateless transports without the hook still get a tool-specific fallback.
    return _session_from_user_agent(headers.get(b"user-agent", b"").decode(errors="replace"))


def _session_from_user_agent(ua: str):
    """'claude-code/2.1 (cli)' -> 'ua:claude-code'; None for generic clients."""
    product = re.sub(r"[^a-z0-9._-]", "", ua.strip().split(" ", 1)[0].split("/", 1)[0].lower())[:40]
    if not product or product in _GENERIC_AGENTS:
        return None
    return f"ua:{product}"


# --- ASGI SSE Handler ---

def _unauthorized(message: str) -> JSONResponse:
    return JSONResponse({"error": "unauthorized", "message": message}, status_code=401,
                        headers={"WWW-Authenticate": 'Bearer realm="memro"'})


async def _authenticate_request():
    """Resolve the caller's agent, or return an error response."""
    auth = current_auth_info.get()
    started = time.monotonic()
    try:
        agent = await asyncio.to_thread(resolve_agent, auth.get("agent_id"), auth.get("token"))
        if (ms := (time.monotonic() - started) * 1000) >= 100:
            logger.info("Slow credential check | auth_ms=%.0f", ms)  # a cache miss, or a slow API
        return agent, None
    except AuthRequired as e:
        return None, _unauthorized(str(e))
    except MemroError as e:
        if e.status_code in (401, 403):
            return None, _unauthorized(str(e))
        return None, JSONResponse({"error": "upstream_error", "message": str(e)}, status_code=502)
    except Exception:
        logger.exception("Memro API unreachable while checking credentials")
        return None, JSONResponse({"error": "upstream_error", "message": "Memro API is unreachable"}, status_code=502)


async def handle_sse(scope, receive, send):
    """Legacy SSE transport. The connection is bound to the agent it
    authenticated as; tool calls on it run as that agent."""
    agent, error = await _authenticate_request()
    if error is not None:
        return await error(scope, receive, send)
    current_agent.set(agent)
    agent_id = agent.agent_id[:12]

    async def wrapped_send(message):
        if message.get("type") == "http.response.body":
            body = message.get("body", b"").decode(errors="ignore")
            if "event: endpoint" in body:
                # The transport advertises /messages/; it is mounted at /sse/messages/.
                message["body"] = re.sub(r"data: /messages/", "data: /sse/messages/", body).encode()
        await send(message)

    async with sse.connect_sse(scope, receive, wrapped_send) as (read_stream, write_stream):
        async def heartbeat_loop():
            while True:
                try:
                    await asyncio.sleep(15)
                    await write_stream.send(JSONRPCNotification(
                        method="notifications/heartbeat", 
                        params={"note": "keep-alive"}
                    ))
                except Exception: break

        logger.info(f"Starting server session for agent {agent_id}")
        server_task = asyncio.create_task(server.run(
            read_stream, 
            write_stream, 
            server.create_initialization_options()
        ))
        heartbeat_task = asyncio.create_task(heartbeat_loop())
        
        await asyncio.wait([server_task, heartbeat_task], return_when=asyncio.FIRST_COMPLETED)
        heartbeat_task.cancel()
        logger.info(f"Server session terminated for agent {agent_id}")

async def handle_messages(scope, receive, send):
    """Directly proxy POST messages to the transport."""
    logger.debug(f"Proxying POST message for session {current_session_id.get()}")
    await sse.handle_post_message(scope, receive, send)

async def handle_healthz(request):
    """Liveness probe for load balancers and blue-green deploys."""
    return PlainTextResponse("ok")

# --- Streamable HTTP (/mcp): the current MCP transport, authenticated by API key ---

# Stateless: every request carries its own API key, so any instance (blue or
# green) can serve it and nothing is lost when a deploy swaps colors.
session_manager = StreamableHTTPSessionManager(app=server, json_response=False, stateless=True)


class StreamableHTTPApp:
    """ASGI endpoint for /mcp. Requires `Authorization: Bearer memro_sk_...`."""

    async def __call__(self, scope, receive, send):
        token = current_auth_info.get().get("token") or ""
        if not token.startswith(API_KEY_PREFIX):
            return await _unauthorized("Send Authorization: Bearer <memro_sk_ API key>. Run `npx memro-cli connect` to get one.")(scope, receive, send)
        agent, error = await _authenticate_request()
        if error is not None:
            return await error(scope, receive, send)
        # Reuse this request's identity. A second lookup inside call_tool
        # could otherwise perform blocking I/O on the event loop after eviction.
        token_ctx = current_agent.set(agent)
        try:
            await session_manager.handle_request(scope, receive, send)
        finally:
            current_agent.reset(token_ctx)


@contextlib.asynccontextmanager
async def lifespan(app):
    async with session_manager.run():
        yield


# Final App Assembly
_base_app = Starlette(
    lifespan=lifespan,
    # Debug pages leak stack traces; enable only for local development.
    debug=os.getenv("MCP_DEBUG") == "1",
    routes=[
        Route("/healthz", endpoint=handle_healthz, methods=["GET"]),
        Route("/mcp", endpoint=StreamableHTTPApp(), methods=["GET", "POST", "DELETE"]),
        Mount("/sse/messages", app=handle_messages),
        Mount("/sse", app=handle_sse),
    ]
)
starlette_app = AuthMiddleware(_base_app)

def main():
    transport_mode = os.getenv("MCP_TRANSPORT", "stdio").lower()
    if transport_mode == "sse":
        port = int(os.getenv("MCP_PORT", "8080"))
        workers = int(os.getenv("MCP_WORKERS", "1"))
        loop = "uvloop" if uvloop_available else "auto"
        # uvicorn.run manages its own event loop
        uvicorn.run("memro_mcp.server:starlette_app", host="0.0.0.0", port=port, workers=workers, loop=loop)
    else:
        # stdio requires an active loop for the context manager
        async def run_stdio():
            async with stdio_server() as (read, write):
                await server.run(read, write, server.create_initialization_options())
        
        if uvloop_available:
            uvloop.install()
        asyncio.run(run_stdio())

if __name__ == "__main__":
    main()
