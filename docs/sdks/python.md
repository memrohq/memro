# Python SDK

> Also on memro.co: [memro.co/docs/sdk-python.html](https://memro.co/docs/sdk-python.html)

```bash
pip install memro    # Python 3.8+
```

## Connect

```python
from memro import Agent

agent = Agent.from_env()                       # MEMRO_API_KEY (and optional MEMRO_BASE_URL)
agent = Agent.from_api_key("memro_sk_...")     # explicit key, Memro Cloud
agent = Agent.connect("memro_sk_...", base_url="http://localhost:8081")  # self-hosted
```

Self-owned identity (the private key is generated here and never sent):

```python
agent = Agent.create()                 # registers the public key
agent.save("identity.json")            # keep secret; it can't be recovered
agent = Agent.from_file("identity.json")
```

`Agent.from_env()` also accepts `MEMRO_AGENT_ID` + `MEMRO_PRIVATE_KEY`.

## Memories

```python
m = agent.remember(
    "The billing service was rewritten in Go",
    type="semantic",                     # episodic | semantic | procedural | profile | None (auto)
    visibility="private",
    event_date="2026-03-01T00:00:00Z",   # optional
    session_id=None,                     # optional UUID
    metadata={"source": "standup"},
)
agent.get_recent(limit=20, type="profile")      # list[Memory], newest first
agent.delete_memory(m.id)                       # True, or False if it didn't exist
agent.export()                                  # ExportData(total, memories, ...)
```

## Search

```python
# min_score keeps results whose similarity to the query is at least 0.3
for r in agent.recall("what language is billing in?", limit=5, mode="hybrid", min_score=0.3):
    print(r.similarity, r.content)               # SearchResult (score orders, similarity measures relevance)

agent.recall_temporal("deploy incidents", after_date="2026-09-01T00:00:00Z", temporal_weight=0.6)

# Ask for neighboring turns and suppress matches below a cosine floor
agent.client.search(agent.agent_id, "where did we move?", agent._private_key,
                    context_mode="session", min_similarity=0.25, return_response=True)
```

`mode` is `hybrid` (default), `semantic` or `keyword`.

## Memory engine

```python
ans = agent.reason("why did 500s spike after the billing release?")
print(ans.answer, ans.confidence, ans.based_on)

agent.evolve()                          # EvolutionResult
agent.resolve_conflict(a_id, b_id)      # {"Resolved": id} or {"Ambiguous": [...]}
agent.memory_chain(m.id)                # MemoryChain
agent.timeline(m.id)                    # MemoryTimeline
agent.stats()                           # TemporalStats
agent.usage()                           # dict
```

## Files and webhooks

```python
up = agent.upload_file("notes.pdf")                    # stores the file and a memory of its text
up = agent.upload_file(("notes.txt", b"...", "text/plain"), remember=False)
agent.upload_image("whiteboard.png")                   # Memory with a description
agent.upload_document("handbook.docx")                 # PDF/Word/PowerPoint/Excel/text -> list[Memory]

agent.add_webhook("https://example.com/memro-hook")
agent.webhooks()
agent.remove_webhook("https://example.com/memro-hook")
```

## Errors and retries

```python
from memro import MemroError, RateLimitError

try:
    agent.remember("...")
except RateLimitError:
    ...                     # 429 after the automatic retries
except MemroError as e:
    print(e.status_code, e.message)
```

`MemroClient(timeout=30, max_retries=2)`: rate-limited requests are retried
(honouring `Retry-After`); gateway errors are retried only for `GET` and
`DELETE`, so a memory is never stored twice.

## LangChain

```python
from memro.integrations.langchain import MemroMemory   # pip install "memro[langchain]"
memory = MemroMemory(agent=agent)
```

## Low-level client

`agent.client` is a `MemroClient` with one method per endpoint
(`search`, `search_temporal`, `reason`, `upload_file`, …) and
`request(method, path, params=, json_body=, files=)` for anything else.
Requests are signed with [v2 signatures](../authentication.md#signed-requests)
when there is no API key.

See the [API reference](../api-reference.md) for response fields.
