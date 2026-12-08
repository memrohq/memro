# LongMemEval retrieval quality plan

## Goal

Improve the evidence returned for multi-session and temporal questions while
keeping the existing search response compatible. Evaluate on the same
LongMemEval-100 subset (100 questions, 94 answerable) with local
`all-MiniLM-L6-v2` embeddings and top 10. Report session coverage and exact
answer-bearing exchange coverage separately: finding the right conversation
does not prove the answer turn was retrieved.

## Implementation order

1. **Diversity:** default to at most two results per source session, retrieve
   at least 50 hybrid candidates, reserve the first available slots for the
   highest-ranked candidate from distinct sessions, then use lexical MMR for
   remaining slots. `SEARCH_MAX_PER_SESSION` and `SEARCH_MMR_ENABLED` are
   configurable.
2. **Answer-ready context:** `context_mode=session` returns matches grouped by
   session, direct hits marked, adjacent turns included, dates attached, and
   sessions ordered newest first. Existing `results` remain unchanged.
3. **Time and updates:** preserve/extract event time, expose before/after event
   filters, and write tenant/agent-scoped update edges when a new memory
   contradicts an older one. Search resolves contradictions by default, with
   an explicit opt-out. `MEMORY_UPDATE_DETECTION=false` disables save-time
   linking.
4. **Optional experiments:** `SEARCH_RERANK_ENABLED` uses a local cross-encoder
   endpoint (`SEARCH_RERANK_URL`); `SEARCH_QUERY_DECOMPOSITION` adds bounded
   clauses alongside the original query. Both default off. The included local
   reranker uses a quantized ONNX MiniLM model and CPU execution.
5. **Abstention:** `min_similarity` and `SEARCH_MIN_SIMILARITY` suppress weak
   semantic hits. The default threshold remains off unless calibrated; the
   benchmark records the threshold curve on the 100-question subset and marks
   it as calibration-only, not an independent validation.

## Benchmark controls

- One local Postgres instance and one local embedding model; systems run one
  at a time and WSL memory stays below 4 GiB.
- Keep the exact 100-question ID list and question order for every arm.
- No real model API keys or paid inference are used. Answer quality is not
  inferred from retrieval-only scores.
- Save question IDs and aggregate scores, not question text, in the result
  artifacts. Use exact answer exchanges as well as source sessions.
- Compare paired question outcomes with exact two-sided McNemar tests and show
  every category. Treat the 100-question subset as a pilot and report ties and
  regressions.

## Status

See `docs/benchmarks/journal/2026-12-08-longmemeval-retrieval-quality.md` for
measured outcomes, paired tests, the corrected same-day comparison, and
remaining limitations. Diversity and grouped context are implemented; the
benchmark shows a direct-answer retrieval tradeoff that needs further tuning.
