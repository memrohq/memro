# When should Memro follow a relationship?

Research and implementation note · 2 January 2027 · [code inspected](https://github.com/memrohq/memro/tree/dbfdbdb19b)

**Keep PostgreSQL and SQLite. Measure whether a specific link supplies missing evidence before letting it change an answer.** A task such as “What depends on the checkout API, and who decided the retry policy?” needs a dependency, a decision and their sources. A search for a file path usually needs just the right file. The success criteria differ.

## Rechecking the archived data

Run `python3 -B bench/longmemeval/graph_coverage.py` in a full checkout. This reads the [eight archived runs](benchmarks/results/longmemeval/ablation-100). It uses the original judgements and pairs rows by question ID, checking that reference sessions agree across runs. There is no new inference, paid API call or production traffic.

The [original comparison](decisions/0023-graph-edges-and-search-expansion.md) reported whether **any** reference session appeared. The table also counts questions with **all** reference sessions in the first 5 or 15 retrieved slots. A repeated session uses another slot. The denominators here are 100 questions, including six abstention cases, for compatibility with that report.

| Run | Answer correct | Any @5 | All @5 | All @15 | Lost / gained all @15 vs A | p95 search |
|---|---:|---:|---:|---:|---:|---:|
| A · Hybrid | 80 | 99 | 79 | 95 | 0 / 0 | 356 ms |
| B · Legacy graph | 78 | 99 | 79 | 91 | 5 / 1 | 808 ms |
| C · Bounded expansion | 76 | 99 | 79 | 90 | 6 / 1 | 662 ms |
| D · C with temporal resolution | 76 | 99 | 79 | 90 | 6 / 1 | 511 ms |
| E · Degree reranking | 81 | 95 | 73 | 95 | 0 / 0 | 428 ms |
| F · Selective graph | 80 | 98 | 77 | 94 | 2 / 1 | 866 ms |
| G · E with session diversity | 80 | 95 | 77 | 98 | 0 / 3 | — |
| H · F with session diversity | 81 | 98 | 81 | 97 | 2 / 4 | — |

Latency values come from ADR 0023. Each arm ran once. Several arms use different code revisions. Aggregate changes are descriptive and cannot establish a causal improvement. In particular, the [later B versus C comparison](benchmarks/results/longmemeval/lme-C-pr60-graph/COMPARE_VS_LME-B-PR60.md) uses different runs and reports **78 → 80**, with unchanged answer-exchange recall. Always name the experiment and arm.

Three findings change what we should test.

1. **Graph expansion can displace useful context.** In C, `graph_diag.nodes_added` reported five additions on 99 questions and `truncated` was true on 98. That arm lost full session coverage on six questions and recovered it on one. The older `graph_result_count` field reads zero even in rows with five diagnostic additions. Record the actual returned source IDs before attributing effects to individual edges.
2. **Answer accuracy and retrieval quality can move in opposite directions.** E fixed two answers and regressed one while reducing all-session coverage at five by six. H's single extra correct answer over A goes away when the six abstention cases are removed. Both scored 75/94 on answerable questions. H reached 77/94 complete at five versus 75/94 for A. Test diversity alone as a control.
3. **Finding the session is only the first step.** On 15 of A's 20 incorrect answers, every reference session was present at 15. Those sessions can still lack the exact answer-bearing turn in the final prompt. Log source spans at retrieval, after budget packing and at the reader. Test the reader with verified evidence before blaming the retrieval stage.

This benchmark concerns personal conversations. It cannot establish whether a coding agent finds the right caller, revision, active owner or regression test.

## Why the current implementation can miss the answer

- The server stores memory-to-memory edges in [PostgreSQL](graph-implementation.md). The [dashboard graph](../server/internal/engine/memgraph.go) can also draw shared mentions and adjacent turns. A visually dense graph can contain very few confirmed dependencies.
- [Defaults](../server/config/config.go) disable general graph writes and graph retrieval but enable update detection. [The linker](../server/internal/engine/linker.go) can therefore handle corrections even with general graph writes off. Confirm actual settings separately for each installation.
- [ExpandGraph](../server/internal/engine/graph.go) starts from hybrid results. Ordinary [search](../server/internal/engine/engine.go) usually cuts the shortlist to the requested limit before graph work. Reranking those rows cannot recover a missing candidate. Degree scoring adds up to 15% for connectivity, counting both directions equally and ignoring the requested relation. A generic hub like Server can outrank the specific dependency.
- A forward `new → old` update edge is useful for history. “What is current?” needs the opposite lookup. `stepEdge` follows directed links forward. The separate supersession logic is important and must remain authoritative. Also, an unrecognised intent currently falls through to multi-hop, which makes “selective” broad.
- A graph-only candidate score uses the seed score, path confidence, distance and relation type. That calculation does not independently measure whether the new passage answers the question. The protected leading slots help, but a weak neighbour can still evict a required source further down.

## What other systems teach us

| Primary source | Technique to test in Memro | Boundary |
|---|---|---|
| [Zep / Graphiti](https://arxiv.org/html/2501.13956v1) and [search recipes](https://help.getzep.com/graphiti/working-with-data/searching) | Keep when a fact applied and when the system learned or invalidated it. Rank from a resolved entity when the question identifies one. | A later import can describe an earlier release. Preserve both clocks. |
| [HippoRAG 2](https://arxiv.org/html/2502.14802v1) | Match the whole question to candidate triples, filter them for relevance, and retain the original passage. | Its recognition stage uses an LLM. Start with exact identifiers, relation direction and existing lexical/semantic scores. |
| [Hindsight](https://arxiv.org/html/2512.12818v1) | Retrieve lexical, semantic, graph and temporal candidates independently and fuse rankings. | Compare against a wider hybrid shortlist at the same cost. Related signals should not get multiple votes for the same fact. |
| [Mem0 and Mem0g](https://arxiv.org/html/2504.19413v1) | In their evaluation, graph memory helped temporal reasoning while ordinary memory did better on multi-hop questions. | Measure each query class separately. Their dataset and models differ from Memro's. |
| [RepoGraph](https://arxiv.org/abs/2410.14684) and [GraphCoder](https://arxiv.org/abs/2406.07003) | Start from actual code structure, symbol references, dependencies and source locations. | Tie code observations to a repository and revision. A generated description cannot prove an import or a live lease. |
| [Cognee](https://www.cognee.ai/small-models-in-ai-memory) and [GLiNER2](https://github.com/fastino-ai/GLiNER2) | Propose typed relations from prose, reject ambiguous endpoints and measure discarded links. | Optional later experiment for prose. Model loading, extraction latency and local disk use need independent measurement. |
| [Microsoft GraphRAG](https://microsoft.github.io/graphrag/) | Community reports can answer broad questions about patterns across many documents. | A system-wide retrospective can tolerate summarisation. A pre-edit check needs current, attributable evidence. |

[Neon](https://neon.com/docs/get-started/why-neon) hosts Postgres. [Neo4j's vector and Cypher retrievers](https://neo4j.com/docs/neo4j-graphrag-python/current/user_guide_rag.html) combine a similarity shortlist with a specified traversal. The latter pattern can be tested with two indexed joins on existing infrastructure. Revisit storage only after profiling shows a bottleneck at identical graph semantics.

## Implementation sequence

**Available in this change.** `memro recall --graph Checkout` and the offline board's connection view show explicit statements from the visible result set with a source line. Source scopes stay separate. No model, backfill, secondary store, extra search, graph expansion or ranking change. These links describe what a note says. They cannot authorize work, decide membership, revoke a claim or prove an assignment is current. The view is a way to inspect candidate links before measuring their value.

**Next experiment.** Build a read-only index of typed assertions. Keep memory IDs as source references. Give a node a stable scoped key such as (tenant, visibility scope, project, kind, canonical repository path, qualified symbol). Track which Git revision supplied a file observation. Store edges separately from the existing memory-to-memory relations, with source ID and span, predicate, endpoints, extractor version, evidence kind, effective interval and observation interval. Index both inbound and outbound predicates. Recheck source and endpoint visibility at read time, including after team revocation. A missing or invisible source invalidates the derived path, including its names and explanation. Never trust a label in free text as a verified identity. Never persist a historical ticket note as a live claim.

**Example.** For “If I edit billing.ts, which checkout test should I run and why?”, resolve the file in this checkout. Walk inbound `depends_on` from billing.ts to checkout.ts, then outbound `tested_by` to checkout.test.ts. Show the dependency line and test source. If an approved decision explains the check, cite its effective version separately. If two billing.ts files match, ask for the exact path or fall back to ordinary recall. If the user asks who is editing, query the live coordinator. If they ask for a count, deduplicate stable event IDs before counting.

**Retrieval trial.** Keep the existing hybrid top results. Before the final cut, inspect a bounded pool of 30–50 authorized candidates. Default to ordinary search. For explicit relationship questions resolve a single anchor and predicate, check one hop, and allow a second only for a supported chain. Consider at most two additional pieces of evidence and require each to fill a missing part of the answer. Keep the original top matches when support is weak. Record a reason for every promotion or rejection. On timeout or stale revision, discard graph additions. Never use a graph failure to relax authorization.

**Evaluation plan.** Freeze a set of coding tasks from held-out repositories. Include renamed symbols, duplicate basenames, old and corrected decisions, a stale branch, an ambiguous actor, handoffs, independent edits, deleted evidence and revoked membership. Label the minimal source spans and expected action, including “insufficient evidence”. Compare hybrid alone, hybrid with diversity alone, a wider hybrid shortlist, typed reranking only, selective one-hop expansion, then optional two-hop and local-model extraction. Hold reader, revision, token budget and candidate budget fixed. Repeat stochastic runs and publish paired wins, regressions and confidence intervals by task type.

Proposed launch gates are zero cross-scope disclosures in the isolation suite, at least 95% human-verified precision on actionable relations with extraction coverage reported, no drop in exact-answer coverage at three on direct lookups, a repeatable gain in correct actions on dependency and decision tasks, and at most 50 ms extra p95 search time. Track prompt tokens, ingestion cost and cold memory separately. Keep edit checks and automatic graph retrieval off the experimental path until those gates pass.
