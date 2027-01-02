// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package engine implements memory search, reasoning, conflict resolution and
// consolidation on top of Postgres + pgvector.
package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pgvector/pgvector-go"

	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/metrics"
	"github.com/memrohq/memro/server/internal/recallcache"
)

var ErrNotFound = errors.New("not found")

// Indexer queues memories for embedding.
type Indexer interface {
	Enqueue(memoryID uuid.UUID, agentID string, tenantID uuid.UUID, content string)
}

type Engine struct {
	embeddingQueryTimeout time.Duration
	hnswMinDocuments      int
	hnswHalfvec           bool
	iterative             atomic.Pointer[bool]
	pool                  *pgxpool.Pool
	rlspool               *db.RLSPool
	embed                 *embed.Provider
	indexer               Indexer
	cache                 *ResultCache
	now                   func() time.Time
	reranker              Reranker
	slots                 chan struct{} // searches using the database (SetSearchLimit)
	slotWait              time.Duration
	owners                *ownerSlots
}

func New(pool *pgxpool.Pool, provider *embed.Provider, indexer Indexer) *Engine {
	return &Engine{pool: pool, rlspool: db.NewRLSPool(pool), embed: provider, indexer: indexer, cache: NewResultCache(), now: time.Now}
}

func (e *Engine) Cache() *ResultCache { return e.cache }

func (e *Engine) SetReranker(r Reranker) { e.reranker = r }

// SetEmbeddingQueryTimeout configures a shared deadline for all query vectors
// in one recall. Configure before serving. Indexing and SQL use separate budgets.
func (e *Engine) SetEmbeddingQueryTimeout(d time.Duration) { e.embeddingQueryTimeout = d }

func (e *Engine) embeddingContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if e.embeddingQueryTimeout > 0 {
		return context.WithTimeout(ctx, e.embeddingQueryTimeout)
	}
	return ctx, func() {}
}

// queryEmbedding returns nil (not an error) when semantic search is
// unavailable, so callers fall back to keyword search.
func (e *Engine) queryEmbedding(ctx context.Context, q string) []float32 {
	defer since(ctx, "embed", time.Now())
	if e.embed == nil || !e.embed.Enabled() {
		return nil
	}
	v, err := e.embed.EmbedQuery(ctx, q)
	if err != nil {
		slog.Warn("query embedding failed; using keyword search only", "err", err)
		return nil
	}
	return v
}

func (e *Engine) hybridCandidates(ctx, modelCtx context.Context, q domain.SearchQuery, tenantID uuid.UUID, depth int) ([]float32, []keywordHit, error) {
	embedCtx, cancel := context.WithCancel(modelCtx)
	defer cancel()
	ready := make(chan []float32, 1)
	go func() { ready <- e.queryEmbedding(embedCtx, q.Query) }()
	hits, err := e.keywordHits(ctx, q, tenantID, depth)
	if err != nil {
		cancel()
	}
	// Join on failure too so no model request outlives its caller.
	return <-ready, hits, err
}

// --- Search -----------------------------------------------------------------

// Search runs hybrid semantic + keyword search over all of an agent's
// memories, however old. Semantic and keyword candidates are combined with
// Reciprocal Rank Fusion (fuseRRF).
func (e *Engine) Search(ctx context.Context, q domain.SearchQuery, tenantID uuid.UUID) (*domain.SearchResponse, error) {
	var teamID *uuid.UUID
	if q.Team != nil {
		teamID = &q.Team.ID
	}
	ctx = db.WithRLSScope(ctx, tenantID, q.AgentID, teamID)
	start := e.now()
	q = atSearchTime(q, start)
	reference := start
	if q.ValidAt != nil {
		reference = *q.ValidAt
	}
	mode := q.Mode
	if mode == "" {
		mode = "hybrid"
	}
	// With a global reserve, admit the owner before the revision read.
	// Keep the same slot on misses. Owner-only limits still skip hits.
	if e.slots != nil {
		release, err := e.acquireSearch(ctx, tenantID, q.AgentID)
		if err != nil {
			return nil, err
		}
		defer release()
	}
	// Read the revision before loading results. An in-flight search can
	// publish only under its own revision, even if another instance writes.
	var revision uuid.UUID
	var cacheable bool
	if q.Team == nil && q.ValidAt == nil && q.FactStatus == "" && !q.AllTimes {
		revision, cacheable = e.memoryRevision(ctx, q.AgentID, tenantID)
		if cacheable {
			if cached, ok := e.cache.Get(q, tenantID, revision); ok {
				since(ctx, "cache-hit", time.Now())
				metrics.SearchCacheHits.Inc()
				return cached, nil
			}
		}
	}
	metrics.SearchCacheMisses.Inc()
	if e.slots == nil && e.owners != nil {
		release, err := e.acquireSearch(ctx, tenantID, q.AgentID)
		if err != nil {
			return nil, err
		}
		defer release()
	}
	var err error

	// Each list contributes more candidates than the caller asked for, so a
	// strong match from one side can still beat weak matches from the other.
	depth := min(max(q.Limit*5, 50), 100)

	// Hybrid retrieval can start BM25 while the embedding is in flight.
	// Keep both database queries sequential to use one connection at a time.
	trusted := make(map[uuid.UUID]bool)
	var vec []float32
	var hits []keywordHit
	modelCtx, cancelModel := e.embeddingContext(ctx)
	defer cancelModel()
	parallel := mode == "hybrid" && e.embed != nil && e.embed.Enabled()
	if parallel {
		vec, hits, err = e.hybridCandidates(ctx, modelCtx, q, tenantID, depth)
		if err != nil {
			return nil, err
		}
	} else if mode != "keyword" {
		vec = e.queryEmbedding(modelCtx, q.Query)
	}

	var order []uuid.UUID
	var scores, selectionScores map[uuid.UUID]float32
	var reranked bool
	rank := func(ctx context.Context) error {
		if !parallel && (mode != "semantic" || vec == nil) {
			var err error
			hits, err = e.keywordHits(ctx, q, tenantID, depth)
			if err != nil {
				return err
			}
		}
		var semantic []uuid.UUID
		var positiveSimilarity bool
		if vec != nil {
			var err error
			semantic, positiveSimilarity, err = e.semanticIDs(ctx, q, tenantID, vec, depth, trusted)
			if err != nil {
				return err
			}
		}
		keyword := make([]uuid.UUID, len(hits))
		for i, h := range hits {
			keyword[i] = h.id
			trusted[h.id] = h.trusted
		}
		if q.QueryDecomposition {
			modelAvailable := vec != nil
			for _, part := range decomposeQuery(q.Query) {
				subQuery := q
				subQuery.Query = part
				if modelAvailable {
					partVector := e.queryEmbedding(modelCtx, part)
					modelAvailable = partVector != nil
					if !modelAvailable {
						cacheable = false
					}
					if partVector != nil {
						ids, positive, searchErr := e.semanticIDs(ctx, subQuery, tenantID, partVector, depth, trusted)
						if searchErr != nil {
							return searchErr
						}
						positiveSimilarity = positiveSimilarity || positive
						semantic = append(semantic, ids...)
					}
				}
				if mode != "semantic" || vec == nil {
					kw, searchErr := e.keywordHits(ctx, subQuery, tenantID, depth)
					if searchErr != nil {
						return searchErr
					}
					for _, h := range kw {
						trusted[h.id] = h.trusted
						keyword = append(keyword, h.id)
					}
				}
			}
		}
		// During backfill, prefer a keyword hit on ties if all vectors were unrelated.
		first, second := semantic, keyword
		if !positiveSimilarity {
			first, second = keyword, semantic
		}
		order, scores = fuseRRF(first, second, depth*2)
		selectionScores = scores
		if e.reranker != nil && len(order) > 0 {
			rerankedOrder, rerankScores, rerankErr := e.rerank(ctx, q, tenantID, order, scores)
			if rerankErr != nil {
				slog.Warn("local cross-encoder failed; keeping hybrid order", "err", rerankErr)
			} else {
				order = rerankedOrder
				selectionScores = rerankScores
				reranked = true
			}
		}
		return nil
	}
	perSession := q.PerSession
	if perSession <= 0 && q.AdaptiveDiversity && DetectQueryIntent(q.Query) == "aggregation" {
		if q.AggregatePerSession > 0 {
			perSession = q.AggregatePerSession
		} else {
			perSession = 3
		}
	}
	// A one-result cutoff can hide the previous choice before its
	// supersession link is loaded. Reuse the bounded retrieval depth.
	prior := asksPriorChoice(q)
	shortlist := q.Limit
	if prior {
		shortlist = depth
	}
	var results []domain.SearchResult
	var graphDiag *domain.GraphDiagnostics
	resolve := func(txCtx context.Context) error {
		if len(results) > 0 {
			var resultIDs []uuid.UUID
			for _, r := range results {
				if id, err := uuid.Parse(r.MemoryID); err == nil {
					resultIDs = append(resultIDs, id)
				}
			}
			relations, hasUpdates, relErr := e.activeUpdates(txCtx, q, tenantID, resultIDs, reference)
			if relErr != nil {
				return relErr
			}
			intent := DetectQueryIntent(q.Query)
			if resolveAt(reference, results, relations, intent == "aggregation", IsCountingQuery(q.Query)) || hasUpdates {
				cacheable = false
			}
			if q.ResolveContradictions && !prior {
				// Intent-aware demotion:
				// - "historical": user wants past state, do not demote superseded memories
				// - "evolution": user wants both past and present, do not demote superseded memories
				// - "aggregation": items are cumulative events, do not demote
				// - "current" / default: demote superseded memories so current truth surfaces first
				if intent != "historical" && intent != "evolution" && intent != "aggregation" {
					for i := range results {
						if results[i].IsSuperseded {
							results[i].Score *= 0.2
						}
					}
					if q.Order == "" || q.Order == "score" {
						sort.SliceStable(results, func(i, j int) bool {
							return results[i].Score > results[j].Score
						})
					}
				}
			}
		}
		return nil
	}
	load := func(txCtx context.Context) error {
		meta, err := e.selectionMetadata(txCtx, order, q.ProjectID, perSession > 0 || q.MMRDiversity, q.MMRDiversity)
		if err != nil {
			return err
		}
		if len(meta.own) > 0 && len(meta.own) < len(order) {
			if reranked {
				preferProject(order, meta.own, scores, selectionScores)
			} else {
				preferProject(order, meta.own, selectionScores)
			}
		}
		preferEvidence(order, selectionScores, trusted)
		switch {
		case q.MMRDiversity:
			order = pickMMR(order, meta.group, meta.content, selectionScores, shortlist, perSession)
		case perSession > 0:
			order = pickDiverse(order, meta.group, shortlist, perSession)
		case len(order) > shortlist:
			order = order[:shortlist]
		}

		results, err = e.loadResults(txCtx, order, scores, vec)
		if err != nil {
			return err
		}
		if q.MinSimilarity > 0 && vec != nil {
			filtered := results[:0]
			for _, result := range results {
				if result.Similarity != nil && *result.Similarity >= q.MinSimilarity {
					filtered = append(filtered, result)
				}
			}
			results = filtered
		}

		if q.GraphMode != "" {
			return nil
		}
		return resolve(txCtx)
	}
	// Keep connections free while waiting for a model. Ordinary recall has
	// finished embedding by now, so ranking and hydration can share one scope.
	if q.QueryDecomposition || e.reranker != nil {
		if err := rank(ctx); err != nil {
			return nil, err
		}
		err = e.rlspool.Within(ctx, load)
	} else {
		err = e.rlspool.Within(ctx, func(txCtx context.Context) error {
			if err := rank(txCtx); err != nil {
				return err
			}
			return load(txCtx)
		})
	}
	if err != nil {
		return nil, err
	}

	if q.GraphMode != "" {
		// A graph deadline can close the pgx connection. Commit the base
		// recall first so the fallback and update check have a usable scope.
		results, graphDiag = e.ExpandGraph(ctx, q, tenantID, results)
		if err := resolve(ctx); err != nil {
			return nil, err
		}
	}

	if q.TemporalWeight > 0 {
		now := reference
		for i := range results {
			t := resultTime(results[i])
			if !t.IsZero() {
				rec := RecencyScore(t, now)
				results[i].Score = results[i].Score*(1.0-q.TemporalWeight) + rec*q.TemporalWeight
			}
		}
		if q.Order == "" || q.Order == "score" {
			sort.SliceStable(results, func(i, j int) bool {
				return results[i].Score > results[j].Score
			})
		}
	}

	if q.Order == "chronological" {
		sort.SliceStable(results, func(i, j int) bool {
			ti, tj := resultTime(results[i]), resultTime(results[j])
			if ti.Equal(tj) {
				return results[i].Score > results[j].Score
			}
			return ti.Before(tj)
		})
	} else if q.Order == "chronological_desc" {
		sort.SliceStable(results, func(i, j int) bool {
			ti, tj := resultTime(results[i]), resultTime(results[j])
			if ti.Equal(tj) {
				return results[i].Score > results[j].Score
			}
			return ti.After(tj)
		})
	}

	if prior {
		// Keep relevance order among past choices. Never answer a request
		// for the former choice with the current setting or an unstarted plan.
		past := results[:0]
		for _, r := range results {
			if r.IsSuperseded || r.InactiveReason == "expired" {
				past = append(past, r)
			}
		}
		results = past[:min(q.Limit, len(past))]
	}

	var ledger *string
	if q.IncludeLedger && len(results) > 0 {
		anchor := reference
		if q.AnchorDate != nil && !q.AnchorDate.IsZero() {
			anchor = *q.AnchorDate
		}
		rendered := RenderLedgerFromResults(anchor, results)
		if rendered != "" {
			ledger = &rendered
		}
	}
	var contexts []domain.SearchContext
	if q.ContextMode == "session" {
		var hasUpdates bool
		contexts, hasUpdates, err = e.buildSessionContexts(ctx, q, tenantID, results, reference)
		cacheable = cacheable && !hasUpdates
		for _, c := range contexts {
			for _, item := range c.Items {
				if item.ValidUntil != nil || item.InactiveReason == "upcoming" {
					cacheable = false
				}
			}
		}
		if err != nil {
			return nil, err
		}
	}

	resp := &domain.SearchResponse{
		Results:   results,
		Contexts:  contexts,
		Mode:      mode,
		LatencyMS: e.now().Sub(start).Milliseconds(),
		Total:     len(results),
		Ledger:    ledger,
		Graph:     graphDiag,
	}
	// Do not pin a transient embedding outage to the result cache for five minutes.
	if cacheable && (mode == "keyword" || vec != nil || e.embed == nil || !e.embed.Enabled()) {
		e.cache.Set(q, tenantID, resp, revision)
	}
	return resp, nil
}

// rerank scores the first 50 hybrid candidates and keeps the remaining pool
// behind them. Rank-normalized cross-encoder relevance is blended with the
// hybrid score for MMR selection; API result scores retain their original RRF
// meaning.
func (e *Engine) rerank(ctx context.Context, q domain.SearchQuery, tenantID uuid.UUID, order []uuid.UUID, hybridScores map[uuid.UUID]float32) ([]uuid.UUID, map[uuid.UUID]float32, error) {
	defer since(ctx, "rerank", time.Now())
	n := min(50, len(order))
	ids := order[:n]
	rows, err := e.rlspool.Query(ctx, `SELECT id, content FROM memories WHERE id = ANY($1) AND agent_id = $2 AND tenant_id = $3`, ids, q.AgentID, tenantID)
	if err != nil {
		return nil, nil, err
	}
	docByID := make(map[uuid.UUID]string, n)
	for rows.Next() {
		var id uuid.UUID
		var content string
		if err := rows.Scan(&id, &content); err != nil {
			rows.Close()
			return nil, nil, err
		}
		docByID[id] = content
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	docs := make([]string, 0, n)
	validIDs := make([]uuid.UUID, 0, n)
	for _, id := range ids {
		if doc, ok := docByID[id]; ok {
			validIDs = append(validIDs, id)
			docs = append(docs, doc)
		}
	}
	if len(docs) == 0 {
		return order, nil, errors.New("no candidate documents available for reranking")
	}
	scores, err := e.reranker.Score(ctx, q.Query, docs)
	if err != nil {
		return nil, nil, err
	}
	indices := make([]int, len(validIDs))
	for i := range indices {
		indices[i] = i
	}
	sort.SliceStable(indices, func(i, j int) bool { return scores[indices[i]] > scores[indices[j]] })
	selection := make(map[uuid.UUID]float32, len(order))
	for id, score := range hybridScores {
		selection[id] = .5 * score
	}
	out := make([]uuid.UUID, 0, len(order))
	for rank, index := range indices {
		id := validIDs[index]
		crossRank := float32(1) - float32(rank)/float32(max(1, len(indices)))
		cross := .5*crossRank + .5*float32(1/(rank+1))
		selection[id] = .5*hybridScores[id] + .5*cross
		out = append(out, id)
	}
	for _, id := range order {
		if _, ok := docByID[id]; !ok {
			out = append(out, id)
		}
	}
	return out, selection, nil
}

type contextAccumulator struct {
	context domain.SearchContext
	latest  time.Time
}

// Follow each row's own author, including unmatched neighbors. A personal
// memory must never acquire a user email from its saving agent.
const authorJoins = `LEFT JOIN agent_identities ai ON m.team_id IS NOT NULL AND ai.id = m.agent_id AND ai.tenant_id = m.tenant_id
		LEFT JOIN users u ON u.id = ai.user_id`

const attributionColumns = `CASE WHEN m.team_id IS NULL THEN 'personal' ELSE 'team' END, COALESCE(u.email, '')`

// buildSessionContexts returns each matched memory plus its nearest previous
// and next memory in the same session. Items are chronological within a
// session; sessions are newest-first so current values are seen before older
// states. The ordinary results array remains unchanged for compatibility.
func (e *Engine) buildSessionContexts(ctx context.Context, q domain.SearchQuery, tenantID uuid.UUID, results []domain.SearchResult, reference time.Time) ([]domain.SearchContext, bool, error) {
	ids := make([]uuid.UUID, 0, len(results))
	matched := make(map[uuid.UUID]domain.SearchResult, len(results))
	for _, result := range results {
		id, err := uuid.Parse(result.MemoryID)
		if err != nil {
			continue
		}
		ids = append(ids, id)
		matched[id] = result
	}
	if len(ids) == 0 {
		return nil, false, nil
	}
	ctxArgs := []any{ids, q.AgentID, tenantID, q.ProjectID}
	ctxOwner := teamOwner("(m.agent_id = $2 AND m.tenant_id = $3)", q.Team, &ctxArgs)
	ctxOwner += validityFilter(q.ValidAt, q.FactStatus, &ctxArgs)
	rows, err := e.rlspool.Query(ctx, `
		WITH visible AS NOT MATERIALIZED (
			SELECT m.* FROM memories m
			WHERE `+ctxOwner+`
			  AND (m.metadata->>'action' IS NULL OR m.metadata->>'action' NOT IN ('claim', 'release', 'intent', 'handoff'))
			  AND ($4 = '' OR m.project_id IS NULL OR m.project_id = $4)
		), hits AS (
			SELECT id, session_id, created_at FROM visible
			WHERE id = ANY($1) AND session_id IS NOT NULL
		), context_ids AS (
			SELECT id FROM hits
			UNION
			SELECT neighbor.id FROM hits h
			CROSS JOIN LATERAL (
				(SELECT m.id FROM visible m WHERE m.session_id = h.session_id AND m.created_at < h.created_at
				 ORDER BY m.created_at DESC LIMIT 1)
				UNION
				(SELECT m.id FROM visible m WHERE m.session_id = h.session_id AND m.created_at > h.created_at
				 ORDER BY m.created_at LIMIT 1)
			) neighbor
		)
		SELECT m.id, m.session_id, m.content, m.memory_type, COALESCE(m.author_type,''), m.created_at, m.event_date, m.document_date, m.valid_from,m.valid_until,COALESCE(m.fact_status,''),COALESCE(m.saved_by,''), `+attributionColumns+`
		FROM visible m JOIN context_ids c ON c.id = m.id `+authorJoins+`
		ORDER BY COALESCE(m.event_date, m.document_date, m.created_at), m.created_at`, ctxArgs...)
	if err != nil {
		return nil, false, fmt.Errorf("session context: %w", err)
	}
	defer rows.Close()
	var contextIDs []uuid.UUID
	bySession := map[uuid.UUID]*contextAccumulator{}
	for rows.Next() {
		var id, sessionID uuid.UUID
		var item domain.ContextItem
		var created time.Time
		var eventDate, documentDate *time.Time
		if err := rows.Scan(&id, &sessionID, &item.Content, &item.MemoryType, &item.Evidence, &created, &eventDate, &documentDate, &item.ValidFrom, &item.ValidUntil, &item.FactStatus, &item.SavedBy, &item.Scope, &item.Author); err != nil {
			return nil, false, err
		}
		contextIDs = append(contextIDs, id)
		item.MemoryID = id.String()
		item.CreatedAt = created.UTC().Format(time.RFC3339Nano)
		if eventDate != nil {
			value := eventDate.UTC().Format(time.RFC3339Nano)
			item.EventDate = &value
		}
		if documentDate != nil {
			value := documentDate.UTC().Format(time.RFC3339Nano)
			item.DocumentDate = &value
		}
		if hit, ok := matched[id]; ok {
			item.Matched = true
			item.IsSuperseded = hit.IsSuperseded
		}
		acc := bySession[sessionID]
		if acc == nil {
			acc = &contextAccumulator{context: domain.SearchContext{SessionID: sessionID.String()}}
			bySession[sessionID] = acc
		}
		acc.context.Items = append(acc.context.Items, item)
		itemTime := resultTime(domain.SearchResult{CreatedAt: item.CreatedAt, EventDate: item.EventDate, DocumentDate: item.DocumentDate})
		if itemTime.After(acc.latest) {
			acc.latest = itemTime
			acc.context.LatestAt = itemTime.UTC().Format(time.RFC3339Nano)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	relations, hasUpdates, err := e.activeUpdates(ctx, q, tenantID, contextIDs, reference)
	if err != nil {
		return nil, false, err
	}
	accs := make([]*contextAccumulator, 0, len(bySession))
	for _, acc := range bySession {
		searchItems := make([]domain.SearchResult, len(acc.context.Items))
		for i, item := range acc.context.Items {
			searchItems[i] = domain.SearchResult{Validity: item.Validity, MemoryID: item.MemoryID, Content: item.Content,
				CreatedAt: item.CreatedAt, EventDate: item.EventDate, DocumentDate: item.DocumentDate}
		}
		resolveAt(reference, searchItems, relations)
		for i, item := range searchItems {
			acc.context.Items[i].InactiveReason = item.InactiveReason
			acc.context.Items[i].IsSuperseded = acc.context.Items[i].IsSuperseded || item.IsSuperseded
			if item.SupersededBy != nil {
				acc.context.Items[i].SupersededBy = item.SupersededBy
			}
		}
		sort.SliceStable(acc.context.Items, func(i, j int) bool {
			a, b := acc.context.Items[i], acc.context.Items[j]
			// Keep the stream chronological except for an explicit update pair:
			// put the current value immediately before the stale value it replaces.
			if a.IsSuperseded && a.SupersededBy != nil && *a.SupersededBy == b.MemoryID {
				return false
			}
			if b.IsSuperseded && b.SupersededBy != nil && *b.SupersededBy == a.MemoryID {
				return true
			}
			return resultTime(domain.SearchResult{CreatedAt: a.CreatedAt, EventDate: a.EventDate, DocumentDate: a.DocumentDate}).Before(
				resultTime(domain.SearchResult{CreatedAt: b.CreatedAt, EventDate: b.EventDate, DocumentDate: b.DocumentDate}))
		})
		accs = append(accs, acc)
	}
	sort.SliceStable(accs, func(i, j int) bool { return accs[i].latest.After(accs[j].latest) })
	out := make([]domain.SearchContext, 0, len(accs))
	for _, acc := range accs {
		out = append(out, acc.context)
	}
	return out, hasUpdates, nil
}

// anyTerms is a full-text query matching memories that contain any of the
// query's words (stemmed, stop words dropped). It is used for keyword-only
// search, where plainto_tsquery's all-words match found the answer for ~10%
// of LongMemEval questions and this finds it for ~83%. Ranking with
// ts_rank_cd prefers memories with more of the words, close together. Each
// word is quoted, so punctuation in the query cannot break the syntax.
func anyTerms(param int) string {
	return fmt.Sprintf(`to_tsquery('english', COALESCE((SELECT string_agg(quote_literal(w), ' | ')
		FROM unnest(tsvector_to_array(to_tsvector('english', $%d))) AS w), ''))`, param)
}

// decomposeQuery returns bounded, non-empty clauses for opt-in multi-part
// retrieval. The original query is always searched alongside these clauses.
func decomposeQuery(query string) []string {
	parts := []string{query}
	whole := strings.TrimSpace(strings.TrimRight(query, "?;"))
	for _, sentence := range strings.FieldsFunc(query, func(r rune) bool { return r == '?' || r == ';' || r == '\n' }) {
		sentence = strings.TrimSpace(sentence)
		lower := strings.ToLower(sentence)
		if i := strings.Index(lower, " and "); i > 0 {
			left, right := strings.TrimSpace(sentence[:i]), strings.TrimSpace(sentence[i+5:])
			if len(strings.Fields(left)) >= 3 && len(strings.Fields(right)) >= 3 {
				parts = append(parts, left, right)
				continue
			}
		}
		if sentence != "" && sentence != whole && len(strings.Fields(sentence)) >= 3 {
			parts = append(parts, sentence)
		}
	}
	if len(parts) > 4 {
		parts = parts[:4]
	}
	return parts[1:]
}

// diversify applies an MMR-style selection to the hybrid candidate pool.
// Relevance comes from the fused rank; lexical Jaccard similarity penalizes
// near-duplicate chunks. A positive perSession cap also prevents one source
// conversation from taking over the result list.
// projectBoost lifts a memory saved in the caller's project by this share of
// the candidates' score range, above global memories that match about as well
// (#492: a project's own notes lost to older global ones).
const projectBoost = 0.5

func abs32(v float32) float32 {
	if v < 0 {
		return -v
	}
	return v
}

type selectionMetadata struct {
	own            []uuid.UUID
	group, content map[uuid.UUID]string
}

// Project ranking and diversification inspect the same bounded candidate
// list. Only lexical diversity (MMR) needs the text of unselected memories.
func (e *Engine) selectionMetadata(ctx context.Context, order []uuid.UUID, project string, groups, mmr bool) (selectionMetadata, error) {
	var meta selectionMetadata
	if len(order) == 0 || (!groups && (project == "" || len(order) == 1)) {
		return meta, nil
	}
	rows, err := e.rlspool.Query(ctx, `SELECT id, COALESCE(project_id=$2 AND $2<>'',false),
 CASE WHEN $3 THEN COALESCE(session_id::text,'f:' || file_id::text,'m:' || id::text) ELSE '' END,
 CASE WHEN $4 THEN content ELSE '' END
 FROM memories WHERE id = ANY($1)`, order, project, groups, mmr)
	if err != nil {
		return meta, err
	}
	defer rows.Close()
	if groups {
		meta.group = make(map[uuid.UUID]string, len(order))
	}
	if mmr {
		meta.content = make(map[uuid.UUID]string, len(order))
	}
	for rows.Next() {
		var id uuid.UUID
		var own bool
		var group, text string
		if err := rows.Scan(&id, &own, &group, &text); err != nil {
			return meta, err
		}
		if own {
			meta.own = append(meta.own, id)
		}
		if groups {
			meta.group[id] = group
		}
		if mmr {
			meta.content[id] = text
		}
	}
	return meta, rows.Err()
}

// Adjust each score map, then sort by the map used for selection.
func preferProject(order, own []uuid.UUID, maps ...map[uuid.UUID]float32) {
	for _, m := range maps {
		lo, hi := m[order[0]], m[order[0]]
		for _, id := range order {
			lo, hi = min(lo, m[id]), max(hi, m[id])
		}
		for _, id := range own {
			// Half the range lifts it over weaker global matches in a large pool;
			// a tenth of its own score lets it pass a close one in a small pool, or a tie.
			m[id] += max((hi-lo)*projectBoost, abs32(m[id])*0.1, 1e-6)
		}
	}
	selection := maps[len(maps)-1]
	sort.SliceStable(order, func(i, j int) bool { return selection[order[i]] > selection[order[j]] })
}

const mmrRelevanceWeight = 0.72

type mmrItem struct {
	id    uuid.UUID
	group string
	score float32
	terms map[string]struct{}
}

// pickMMR chooses high-ranked candidates while penalizing lexical overlap with
// already selected chunks. The score is rank-based relevance plus a novelty
// reward. Rank order breaks ties deterministically.
func pickMMR(order []uuid.UUID, group map[uuid.UUID]string, content map[uuid.UUID]string, scores map[uuid.UUID]float32, limit, perSession int) []uuid.UUID {
	items := make([]mmrItem, 0, len(order))
	for _, id := range order {
		g := group[id]
		if g == "" {
			g = "m:" + id.String()
		}
		items = append(items, mmrItem{id: id, group: g, score: scores[id], terms: retrievalTerms(content[id])})
	}
	selected := make([]mmrItem, 0, min(limit, len(items)))
	used := make([]bool, len(items))
	counts := map[string]int{}
	groups := make(map[string]struct{}, len(items))
	for _, item := range items {
		groups[item.group] = struct{}{}
	}
	// Reserve most of a short result list for distinct conversations when the
	// candidate pool has enough. The remaining slots can add a second useful
	// chunk from a conversation, up to the caller's cap.
	minUnique := min(limit, min(8, len(groups)))
	for len(selected) < limit && len(selected) < len(items) {
		best, bestScore := -1, float32(-1e9)
		requireNewSession := len(counts) < minUnique
		for i, candidate := range items {
			if used[i] || (perSession > 0 && counts[candidate.group] >= perSession) {
				continue
			}
			if requireNewSession && counts[candidate.group] > 0 {
				continue
			}
			maxOverlap := float32(0)
			if !requireNewSession {
				for _, chosen := range selected {
					if overlap := jaccard(candidate.terms, chosen.terms); overlap > maxOverlap {
						maxOverlap = overlap
					}
				}
			}
			mmr := mmrRelevanceWeight*candidate.score - (1-mmrRelevanceWeight)*maxOverlap
			if best < 0 || mmr > bestScore {
				best, bestScore = i, mmr
			}
		}
		if best < 0 {
			break
		}
		used[best] = true
		selected = append(selected, items[best])
		counts[items[best].group]++
	}
	out := make([]uuid.UUID, 0, len(selected))
	for _, item := range selected {
		out = append(out, item.id)
	}
	return out
}

// ExplainResults copies the result rows so an opt-in explanation cannot
// change a cached response. Overlap describes literal terms, not embeddings.
func ExplainResults(query string, results []domain.SearchResult) []domain.SearchResult {
	terms := retrievalTerms(query)
	out := make([]domain.SearchResult, len(results))
	copy(out, results)
	for i := range out {
		r := &out[i]
		r.ProjectScope = "global"
		if r.ProjectScoped {
			r.ProjectScope = "project"
		}
		var hits []string
		for word := range retrievalTerms(r.Content) {
			if _, ok := terms[word]; ok && len(word) <= 80 {
				hits = append(hits, word)
			}
		}
		sort.Strings(hits)
		r.Matched = hits[:min(len(hits), 16)]
	}
	return out
}

func retrievalTerms(text string) map[string]struct{} {
	terms := make(map[string]struct{})
	for _, term := range strings.FieldsFunc(strings.ToLower(text), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	}) {
		if len([]rune(term)) > 1 {
			terms[term] = struct{}{}
		}
	}
	return terms
}

func jaccard(a, b map[string]struct{}) float32 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	intersection := 0
	for term := range a {
		if _, ok := b[term]; ok {
			intersection++
		}
	}
	union := len(a) + len(b) - intersection
	if union == 0 {
		return 0
	}
	return float32(intersection) / float32(union)
}

// pickDiverse is diversify's selection, separate for testing.
func pickDiverse(order []uuid.UUID, group map[uuid.UUID]string, limit, perSession int) []uuid.UUID {
	out := make([]uuid.UUID, 0, limit)
	taken := map[uuid.UUID]bool{}
	count := map[string]int{}
	groups := map[string]struct{}{}
	for _, id := range order {
		g := group[id]
		if g == "" {
			g = "m:" + id.String()
		}
		groups[g] = struct{}{}
	}
	minUnique := min(limit, min(8, len(groups)))
	for _, id := range order {
		g := group[id]
		if g == "" {
			g = "m:" + id.String()
		}
		if len(out) >= minUnique {
			break
		}
		if count[g] > 0 {
			continue
		}
		count[g] = 1
		taken[id] = true
		out = append(out, id)
	}
	for _, id := range order {
		if len(out) == limit {
			break
		}
		if !taken[id] {
			g := group[id]
			if g == "" {
				g = "m:" + id.String()
			}
			if perSession > 0 && count[g] >= perSession {
				continue
			}
			count[g]++
			out = append(out, id)
		}
	}
	return out
}

// rrfK is the usual Reciprocal Rank Fusion constant.
const rrfK = 60.0

// fuseRRF merges two ranked lists with Reciprocal Rank Fusion, weighting both
// equally: each item scores the sum of 1/(rrfK+rank) over the lists it is in.
// It returns the top limit IDs and their scores scaled to 0..1 (1 = first in
// both lists). With unequal weights, or lists cut to limit before fusing, one
// side's best match can rank below the other side's weakest and never be
// returned.
func fuseRRF(first, second []uuid.UUID, limit int) ([]uuid.UUID, map[uuid.UUID]float32) {
	scores := map[uuid.UUID]float32{}
	var order []uuid.UUID
	// Preserve list priority for ties, but accumulate by rank. Decomposed
	// queries can repeat an ID, and float32 addition depends on the order.
	for _, list := range [][]uuid.UUID{first, second} {
		for _, id := range list {
			if _, ok := scores[id]; !ok {
				order = append(order, id)
				scores[id] = 0
			}
		}
	}
	for rank := range max(len(first), len(second)) {
		weight := float32(1 / (rrfK + float64(rank+1)))
		if rank < len(first) {
			scores[first[rank]] += weight
		}
		if rank < len(second) {
			scores[second[rank]] += weight
		}
	}
	best := float32(2 / (rrfK + 1))
	for id := range scores {
		scores[id] = min(1, scores[id]/best)
	}
	sort.SliceStable(order, func(i, j int) bool { return scores[order[i]] > scores[order[j]] })
	if len(order) > limit {
		order = order[:limit]
	}
	return order, scores
}

// searchableFilter leaves out task coordination entries. Every search path,
// graph expansion included, uses it. Memories of any age are searched: a
// 90-day cutoff carried over from the Rust backend hid every older rule and
// decision from recall (ADR 0036, P0).
const searchableFilter = `
		  AND (m.metadata->>'action' IS NULL OR m.metadata->>'action' NOT IN ('claim', 'release', 'intent', 'handoff'))`

// searchableIDs returns the ids that the search filters (agent, tenant,
// searchableFilter, memory type, project) allow.
func (e *Engine) searchableIDs(ctx context.Context, q domain.SearchQuery, tenantID uuid.UUID, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	args := []any{q.AgentID, tenantID, ids}
	rows, err := e.rlspool.Query(ctx, `SELECT m.id FROM memories m
		WHERE `+ownerClause(q, &args)+` AND m.id = ANY($3)`+searchableFilter+queryFilter(q, &args)+candidateUpdatesFilter(q, &args, false), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ok := map[uuid.UUID]bool{}
	for rows.Next() {
		var id uuid.UUID
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ok[id] = true
	}
	return ok, rows.Err()
}

// ownerClause is whose memories a search reads: the agent's own ($1, $2), and,
// in a team, what the team's policy shares (ADR 0045). Profile memories are
// never shared, and queryFilter still keeps a teammate's memory to this project.
func ownerClause(q domain.SearchQuery, args *[]any) string {
	return teamOwner("(m.agent_id = $1 AND m.tenant_id = $2)", q.Team, args)
}

// teamOwner widens an own-memories condition with what the team shares.
func teamOwner(own string, t *domain.TeamScope, args *[]any) string {
	if t == nil {
		return own
	}
	return "(" + own + " OR (" + t.SharedSQL("m.", args) + "))"
}

// queryFilter narrows a search to the query's memory type and project: a
// project sees its own and global memories, never another project's (ADR 0044).
func queryFilter(q domain.SearchQuery, args *[]any) string {
	sql := validityFilter(q.ValidAt, q.FactStatus, args)
	if q.MemoryType != "" {
		*args = append(*args, q.MemoryType)
		sql += fmt.Sprintf(" AND m.memory_type = $%d", len(*args))
	}
	if q.ProjectID != "" {
		*args = append(*args, q.ProjectID)
		sql += fmt.Sprintf(" AND (m.project_id IS NULL OR m.project_id = $%d)", len(*args))
	}
	return sql
}

// WaitForIndex allows the ordinary background worker to finish a recent
// batch before the search. The optional delays never hold a connection.
// Recheck the same authorized scope, even if a different server did the work.
// A persistent backlog still returns partial results and the pending flag.
func (e *Engine) WaitForIndex(ctx context.Context, q domain.SearchQuery, tenant uuid.UUID, budget time.Duration) (bool, error) {
	started := time.Now()
	pending, err := e.IndexPending(ctx, q, tenant)
	if err != nil || !pending || budget <= 0 {
		return pending, err
	}
	for _, offset := range []time.Duration{budget / 2, budget} {
		if remaining := time.Until(started.Add(offset)); remaining > 0 {
			select {
			case <-ctx.Done():
				return true, ctx.Err()
			case <-time.After(remaining):
			}
		}
		pending, err = e.IndexPending(ctx, q, tenant)
		if err != nil || !pending || time.Since(started) >= budget {
			break
		}
	}
	return pending, err
}

// IndexPending reports whether a visible memory is awaiting an embedding
// for the current model. Reuse the backfill condition and the search scope.
// It is deliberately opt-in because checking a complete index can scan a scope.
func (e *Engine) IndexPending(ctx context.Context, q domain.SearchQuery, tenant uuid.UUID) (bool, error) {
	if q.Mode == "keyword" || e.embed == nil || !e.embed.Enabled() {
		return false, nil
	}
	q = atSearchTime(q, e.now())
	args := []any{q.AgentID, tenant, e.embed.Model()}
	scope := ownerClause(q, &args) + searchableFilter + queryFilter(q, &args)
	var pending bool
	err := e.rlspool.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM memories m WHERE `+scope+` AND NOT EXISTS (
			SELECT 1 FROM memory_embeddings v WHERE v.memory_id=m.id AND v.model=$3))`, args...).Scan(&pending)
	return pending, err
}

func (e *Engine) semanticIDs(ctx context.Context, q domain.SearchQuery, tenantID uuid.UUID, vec []float32, limit int, trusted map[uuid.UUID]bool) ([]uuid.UUID, bool, error) {
	defer since(ctx, "vector", time.Now())
	if e.useHNSW(ctx, q, tenantID, len(vec)) {
		ids, positive, err := e.queryVectors(ctx, q, tenantID, vec, limit, true, trusted)
		if err != nil || len(ids) >= limit {
			return ids, positive, err
		}
		// A selective tenant/project filter can exhaust the iterative scan.
		// Repeat exactly with identical scope instead of returning a short page.
	}
	return e.queryVectors(ctx, q, tenantID, vec, limit, false, trusted)
}

type keywordHit struct {
	id      uuid.UUID
	rank    float32
	trusted bool
}

// BM25 constants: how fast repeats of a word stop adding (k1), and how much a
// long memory is discounted (b).
const bm25K1, bm25B = 1.2, 0.75

// keywordHits ranks the memories that contain any of the query's words (stemmed,
// stop words dropped) with BM25: a word counts more the fewer of the agent's
// memories contain it, repeats count less, and long memories are discounted.
// Postgres's ts_rank_cd weighs every word alike, so mixed into hybrid search an
// any-word match ranked memories sharing common words first (LongMemEval);
// all-words matching avoided that but found little. Personal searches use
// transactional document frequencies. Other scopes count the exact visible set.
// When the sum of term frequencies could overflow the shortlist, reserve
// up to 256 of its 5,000 places for the rarest terms. Fill the remainder
// with ordinary any-word matches. The same visibility rules apply to both.
func (e *Engine) keywordHits(ctx context.Context, q domain.SearchQuery, tenantID uuid.UUID, limit int) ([]keywordHit, error) {
	defer since(ctx, "keyword", time.Now())
	args := []any{q.AgentID, tenantID, q.Query, limit}
	scope := ownerClause(q, &args) + searchableFilter + queryFilter(q, &args)
	// Keep the candidate-local average length below. Substituting the
	// full corpus average would change the existing BM25 scores.
	var counts string
	if q.Team == nil && q.MemoryType == "" && q.ValidAt == nil && q.FactStatus == "" {
		bucket := "tenant_id=$2 AND agent_id=$1"
		if q.ProjectID != "" {
			// queryFilter appended the project as the last argument.
			bucket += fmt.Sprintf(" AND project IN (''::bytea,memro_keyword_key($%d))", len(args))
		}
		counts = fmt.Sprintf(`corpus AS (SELECT sum(documents)::bigint AS n FROM memory_keyword_stats WHERE %[1]s AND term=''::bytea),
 frequencies AS MATERIALIZED (
 SELECT w,(SELECT sum(documents)::bigint FROM memory_keyword_stats WHERE %[1]s AND term=memro_keyword_key(w)) AS df
 FROM unnest(tsvector_to_array(to_tsvector('english', $3))) AS w)`, bucket)
	} else {
		counts = fmt.Sprintf(`corpus AS (SELECT count(*) AS n FROM memories m WHERE %[1]s),
 frequencies AS MATERIALIZED (
 SELECT w, (SELECT count(*) FROM memories m WHERE %[1]s
 AND memro_tsv(m.content) @@ to_tsquery('simple', quote_literal(w))) AS df
 FROM unnest(tsvector_to_array(to_tsvector('english', $3))) AS w)`, scope)
	}
	visible := scope + candidateUpdatesFilter(q, &args, false)
	match := `SELECT m.id, m.project_id IS NOT NULL AS in_project, COALESCE(m.author_type IN ('user','verifier'),false) AS trusted, memro_tsv(m.content) AS tsv
		FROM memories m WHERE ` + visible + ` AND memro_tsv(m.content) @@ `
	anyWord := match + `(SELECT to_tsquery('simple', string_agg(quote_literal(w), ' | ')) FROM weights)`
	shortlist := `cand AS (` + anyWord + ` LIMIT 5000)`
	// A single alphanumeric word cannot crowd out another term.
	if strings.IndexFunc(strings.TrimSpace(q.Query), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }) >= 0 {
		// A generic plan can estimate one match for a large owner and
		// scan every note for the reserved term. Plan with the actual
		// scope values, still in one round trip.
		args = append([]any{pgx.QueryExecModeExec}, args...)
		// Bound the ordinary scan before the anti join. At most len(priority)
		// rows can overlap, so 5,000 ordinary matches always suffice to fill
		// the remaining slots. Moving the limit outside regressed cold recall.
		// Only current-intent searches can hide rows beyond scope. Keep
		// BM25 weights unchanged, but count eligible matches for the
		// reservation. The 257th match already exceeds its entire budget.
		budget := `SELECT w, sum(df) OVER () AS total, sum(df) OVER (ORDER BY df,w) AS budget
			      FROM frequencies WHERE df>0`
		if visible != scope {
			budget = `WITH eligible_counts AS MATERIALIZED (
				SELECT f.w, (SELECT count(*) FROM (
				SELECT 1 FROM memories m WHERE ` + visible + `
				AND memro_tsv(m.content) @@ to_tsquery('simple', quote_literal(f.w))
				LIMIT 257) eligible) AS df
				FROM frequencies f WHERE f.df>0 AND (SELECT sum(df) FROM frequencies)>5000)
				SELECT w, (SELECT sum(df) FROM frequencies) AS total,
				        sum(df) OVER (ORDER BY df,w) AS budget
				FROM eligible_counts WHERE df>0`
		}
		shortlist = `rare AS MATERIALIZED (
			SELECT to_tsquery('simple', string_agg(quote_literal(w), ' | ')) AS terms
			FROM (` + budget + `) ranked
			WHERE total>5000 AND budget<=256),
		priority AS MATERIALIZED (` + match + `(SELECT terms FROM rare)
			AND (SELECT terms FROM rare) IS NOT NULL LIMIT 256),
		cand AS (
			SELECT * FROM priority
			UNION ALL
			(SELECT ordinary.* FROM (` + anyWord + ` LIMIT 5000) ordinary
			 WHERE NOT EXISTS (SELECT 1 FROM priority p WHERE p.id=ordinary.id)
			 LIMIT (SELECT 5000-count(*) FROM priority)))`
	}
	// A decision can fall out of the keyword shortlist before rank fusion
	// gets to prefer its project. As in offline recall, give full multi-term
	// project matches a 50% lexical bonus when competing with global notes.
	// Count all query stems, including terms absent from the corpus.
	projectFactor := ""
	if q.ProjectID != "" {
		projectFactor = ` * CASE WHEN bool_or(c.in_project) AND count(*) > 1
			AND count(*) = (SELECT count(*) FROM frequencies)
			AND EXISTS (SELECT 1 FROM cand WHERE NOT in_project)
			THEN 1.5 ELSE 1 END`
	}
	sql := fmt.Sprintf(`WITH `+counts+`,
 weights AS (
 SELECT w, ln(1 + (c.n - t.df + 0.5) / (t.df + 0.5)) AS idf
 FROM frequencies t, corpus c WHERE t.df > 0),
	%[1]s,
	dl AS MATERIALIZED (SELECT GREATEST(avg(length(tsv)), 1) AS avg FROM cand)
	SELECT c.id, (SUM(wt.idf * cardinality(u.positions) * (%[2]g + 1)
		/ (cardinality(u.positions) + %[2]g * (1 - %[3]g + %[3]g * length(c.tsv) / dl.avg)))%[4]s)::REAL AS rank, bool_or(c.trusted) AS trusted
	FROM cand c CROSS JOIN dl CROSS JOIN LATERAL unnest(c.tsv) AS u JOIN weights wt ON wt.w = u.lexeme
	GROUP BY c.id ORDER BY rank DESC, trusted DESC, c.id LIMIT $4`, shortlist, bm25K1, bm25B, projectFactor)
	rows, err := e.rlspool.Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("keyword search: %w", err)
	}
	defer rows.Close()
	var hits []keywordHit
	for rows.Next() {
		var h keywordHit
		if err := rows.Scan(&h.id, &h.rank, &h.trusted); err != nil {
			return nil, err
		}
		hits = append(hits, h)
	}
	return hits, rows.Err()
}

// loadResults loads the memories in ids, in that order, with their scores and,
// when vec is the query's embedding, their cosine similarity to it.
func (e *Engine) loadResults(ctx context.Context, ids []uuid.UUID, scores map[uuid.UUID]float32, vec []float32) ([]domain.SearchResult, error) {
	defer since(ctx, "load", time.Now())
	results := []domain.SearchResult{}
	if len(ids) == 0 {
		return results, nil
	}
	// Tracking shares the recall transaction. Skip busy counters so a row
	// lock cannot time out the update and abort hydration of all results.
	if _, err := e.rlspool.Exec(ctx, `UPDATE memories SET access_count = COALESCE(access_count, 0) + 1,
		last_accessed_at = NOW() WHERE id IN (
			SELECT m.id FROM memories m WHERE m.id = ANY($1) ORDER BY m.id FOR UPDATE SKIP LOCKED
		)`, ids); err != nil {
		slog.Warn("access tracking failed", "err", err)
	}
	var model string
	var qvec any // NULL when there's no query embedding
	if vec != nil {
		qvec = pgvector.NewVector(vec)
		model = e.embed.Model()
	}
	rows, err := e.rlspool.Query(ctx, `SELECT m.id, m.content, m.memory_type, m.created_at, m.asset_url, COALESCE(m.author_type,''), m.document_date,
			m.event_date, m.session_id, (1 - (emb.embedding <=> $2))::REAL, m.valid_from,m.valid_until,COALESCE(m.fact_status,''),
			`+attributionColumns+`,COALESCE(m.saved_by,''),m.project_id IS NOT NULL
		FROM memories m LEFT JOIN memory_embeddings emb ON emb.memory_id = m.id AND emb.dims = $3 AND emb.model = $4
		`+authorJoins+`
		WHERE m.id = ANY($1)`, ids, qvec, len(vec), model)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byID := map[uuid.UUID]domain.SearchResult{}
	for rows.Next() {
		var id uuid.UUID
		var r domain.SearchResult
		var created time.Time
		var docDate *time.Time
		var evDate *time.Time
		var sessID *uuid.UUID
		if err := rows.Scan(&id, &r.Content, &r.MemoryType, &created, &r.AssetURL, &r.Evidence, &docDate, &evDate, &sessID, &r.Similarity, &r.ValidFrom, &r.ValidUntil, &r.FactStatus, &r.Scope, &r.Author, &r.SavedBy, &r.ProjectScoped); err != nil {
			return nil, err
		}
		r.Evidence = evidence(r.Evidence)
		r.MemoryID = id.String()
		r.CreatedAt = created.UTC().Format(time.RFC3339Nano)
		if docDate != nil {
			s := docDate.UTC().Format(time.RFC3339Nano)
			r.DocumentDate = &s
		}
		if evDate != nil {
			s := evDate.UTC().Format(time.RFC3339Nano)
			r.EventDate = &s
		}
		if sessID != nil {
			s := sessID.String()
			r.SessionID = &s
		}
		byID[id] = r
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, id := range ids {
		if r, ok := byID[id]; ok {
			r.Score = scores[id]
			results = append(results, r)
		}
	}
	return results, nil
}

func resultTime(r domain.SearchResult) time.Time {
	if r.EventDate != nil && *r.EventDate != "" {
		if t, err := time.Parse(time.RFC3339Nano, *r.EventDate); err == nil {
			return t
		}
		if t, err := time.Parse(time.RFC3339, *r.EventDate); err == nil {
			return t
		}
	}
	if r.DocumentDate != nil && *r.DocumentDate != "" {
		if t, err := time.Parse(time.RFC3339Nano, *r.DocumentDate); err == nil {
			return t
		}
		if t, err := time.Parse(time.RFC3339, *r.DocumentDate); err == nil {
			return t
		}
	}
	if r.CreatedAt != "" {
		if t, err := time.Parse(time.RFC3339Nano, r.CreatedAt); err == nil {
			return t
		}
		if t, err := time.Parse(time.RFC3339, r.CreatedAt); err == nil {
			return t
		}
	}
	return time.Time{}
}

// flags: [0] the query aggregates across events; [1] it counts things, so
// near-identical memories are separate items and must not collapse.
func resolveSearchContradictions(results []domain.SearchResult, relations []domain.Relation, flags ...bool) {
	agg := len(flags) > 0 && flags[0]
	counting := agg || (len(flags) > 1 && flags[1])

	// An updates edge points from the newer memory to the older one. Older
	// Evolve runs wrote some edges in arbitrary order, so when both ends are
	// in the results their dates decide which one is superseded.
	byID := map[string]int{}
	for i := range results {
		byID[results[i].MemoryID] = i
	}
	for _, rel := range relations {
		if rel.Type != domain.RelUpdates {
			continue
		}
		newer, older := rel.From.String(), rel.To.String()
		oi, ok := byID[older]
		if !ok {
			continue
		}
		if ni, ok := byID[newer]; ok {
			tn, to := effectiveTime(results[ni]), effectiveTime(results[oi])
			if !tn.IsZero() && !to.IsZero() && tn.Before(to) {
				newer, oi = older, ni
			}
		}
		results[oi].IsSuperseded = true
		results[oi].SupersededBy = &newer
	}

	if len(results) < 2 {
		return
	}
	type candidate struct {
		comparison
		at time.Time
	}
	var pair [2]candidate
	facts := pair[:]
	if len(results) > len(pair) {
		facts = make([]candidate, len(results))
	}
	for i, r := range results {
		if hasDecisionParagraph(r.Content) {
			continue
		}
		facts[i].at = effectiveTime(r)
		facts[i].comparison = newComparison(r.Content)
	}
	for i := range facts {
		a := &facts[i]
		if a.at.IsZero() {
			continue
		}
		for j := i + 1; j < len(facts); j++ {
			b := &facts[j]
			if b.at.IsZero() || a.at.Equal(b.at) {
				continue
			}
			conf := a.contradiction(&b.comparison, agg)
			// A restatement makes the older copy redundant, except when counting
			// ("how many tanks do I currently have"), where repeats are separate items.
			if conf >= 0.7 || (!counting && nearDuplicateWords(a.contentWords(), b.contentWords())) {
				older, newer := i, j
				if a.at.After(b.at) {
					older, newer = j, i
				}
				results[older].IsSuperseded = true
				id := results[newer].MemoryID
				results[older].SupersededBy = &id
			}
		}
	}
}

// --- Temporal search ---------------------------------------------------------

type TemporalQuery struct {
	ValidAt         *time.Time
	FactStatus      string
	AgentID         string
	Team            *domain.TeamScope // also what the agent's team shares (ADR 0045)
	Query           string
	AfterDate       *time.Time
	BeforeDate      *time.Time
	AfterEventDate  *time.Time
	BeforeEventDate *time.Time
	SessionID       *uuid.UUID
	AtomicOnly      *bool
	ProjectID       string // as in domain.SearchQuery: this project's and global memories
	TemporalWeight  float32
	Limit           int
}

type TemporalItem struct {
	Scope  string `json:"scope"`
	Author string `json:"author,omitempty"`
	domain.Validity
	MemoryID        string  `json:"memory_id"`
	Content         string  `json:"content"`
	DocumentDate    string  `json:"document_date"`
	EventDate       *string `json:"event_date"`
	IsAtomic        bool    `json:"is_atomic"`
	Score           float32 `json:"score"`
	TemporalContext string  `json:"temporal_context"`
}

// TemporalSearch filters by document/event dates and boosts recent memories:
// score = similarity*(1-w) + recency*w, where recency = 1/(1 + age_days/30).
func (e *Engine) TemporalSearch(ctx context.Context, q TemporalQuery, tenantID uuid.UUID) ([]TemporalItem, error) {
	args := []any{q.AgentID, tenantID}
	where := teamOwner("(m.agent_id = $1 AND m.tenant_id = $2)", q.Team, &args) + ` AND (m.metadata->>'action' IS NULL OR m.metadata->>'action' NOT IN ('claim', 'release', 'intent', 'handoff'))`
	add := func(cond string, v any) {
		args = append(args, v)
		where += fmt.Sprintf(" AND "+cond, len(args))
	}
	if q.AfterDate != nil {
		add("COALESCE(m.document_date, m.created_at) >= $%d", *q.AfterDate)
	}
	if q.BeforeDate != nil {
		add("COALESCE(m.document_date, m.created_at) <= $%d", *q.BeforeDate)
	}
	if q.AfterEventDate != nil {
		add("m.event_date >= $%d", *q.AfterEventDate)
	}
	if q.BeforeEventDate != nil {
		add("m.event_date <= $%d", *q.BeforeEventDate)
	}
	if q.SessionID != nil {
		add("m.session_id = $%d", *q.SessionID)
	}
	if q.AtomicOnly != nil {
		add("COALESCE(m.is_atomic, false) = $%d", *q.AtomicOnly)
	}
	if q.ProjectID != "" {
		add("(m.project_id IS NULL OR m.project_id = $%d)", q.ProjectID)
	}

	where += validityFilter(q.ValidAt, q.FactStatus, &args)
	var simExpr, join, order string
	modelCtx, cancelModel := e.embeddingContext(ctx)
	defer cancelModel()
	if vec := e.queryEmbedding(modelCtx, q.Query); vec != nil {
		// Memories without an embedding yet (just written, or the embedding
		// call failed) are still found by keyword.
		args = append(args, pgvector.NewVector(vec), len(vec), q.Query)
		vi, di, qi := len(args)-2, len(args)-1, len(args)
		tsq := fmt.Sprintf("plainto_tsquery('english', $%d)", qi)
		args = append(args, e.embed.Model())
		join = fmt.Sprintf(" LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.dims = $%d AND e.model = $%d", di, len(args))
		where += fmt.Sprintf(" AND (e.memory_id IS NOT NULL OR memro_tsv(m.content) @@ %s)", tsq)
		simExpr = fmt.Sprintf("COALESCE((1 - (e.embedding <=> $%d))::REAL, ts_rank_cd(memro_tsv(m.content), %s)::REAL)", vi, tsq)
		order = simExpr + " DESC"
	} else {
		args = append(args, q.Query)
		qi := len(args)
		where += fmt.Sprintf(" AND memro_tsv(m.content) @@ plainto_tsquery('english', $%d)", qi)
		simExpr = fmt.Sprintf("ts_rank_cd(memro_tsv(m.content), plainto_tsquery('english', $%d))", qi)
		order = simExpr + " DESC"
	}
	args = append(args, q.Limit*3)
	sql := fmt.Sprintf(`SELECT m.id, m.content, COALESCE(m.document_date, m.created_at), m.event_date,
			COALESCE(m.is_atomic, false),m.valid_from,m.valid_until,COALESCE(m.fact_status,''), %s, `+attributionColumns+`
		FROM memories m%s `+authorJoins+` WHERE %s ORDER BY %s LIMIT $%d`, simExpr, join, where, order, len(args))

	rows, err := e.rlspool.Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("temporal search: %w", err)
	}
	defer rows.Close()
	now := e.now()
	if q.ValidAt != nil {
		now = *q.ValidAt
	}
	items := []TemporalItem{}
	for rows.Next() {
		var id uuid.UUID
		var it TemporalItem
		var doc time.Time
		var ev *time.Time
		var sim float32
		if err := rows.Scan(&id, &it.Content, &doc, &ev, &it.IsAtomic, &it.ValidFrom, &it.ValidUntil, &it.FactStatus, &sim, &it.Scope, &it.Author); err != nil {
			return nil, err
		}
		ageDays := max(float32(0), float32(int(now.Sub(doc).Hours()/24)))
		recency := 1 / (1 + ageDays/30)
		it.MemoryID = id.String()
		it.Score = sim*(1-q.TemporalWeight) + recency*q.TemporalWeight
		it.DocumentDate = doc.UTC().Format(time.RFC3339Nano)
		occurred := "N/A"
		if ev != nil {
			s := ev.UTC().Format(time.RFC3339Nano)
			it.EventDate = &s
			occurred = ev.UTC().Format("2006-01-02")
		}
		it.TemporalContext = fmt.Sprintf("Observed: %s, Occurred: %s", doc.UTC().Format("2006-01-02"), occurred)
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sort.SliceStable(items, func(i, j int) bool { return items[i].Score > items[j].Score })
	if len(items) > q.Limit {
		items = items[:q.Limit]
	}
	return items, nil
}

// --- Reasoning ----------------------------------------------------------------

// Reason answers from memory. Simple questions return the best match; "why /
// how / because" questions expand the knowledge graph around the top hits.
// project, when set, limits it to that project's and global memories.
func (e *Engine) Reason(ctx context.Context, agentID string, tenantID uuid.UUID, query, project string) (*domain.ReasoningResult, error) {
	lower := strings.ToLower(query)
	complex := strings.Contains(lower, "why") || strings.Contains(lower, "how") || strings.Contains(lower, "because")
	sq := domain.SearchQuery{AgentID: agentID, Query: query, Limit: 3, Mode: "semantic", ProjectID: project}
	if complex {
		sq.Limit, sq.Mode = 10, "hybrid"
	}
	res, err := e.Search(ctx, sq, tenantID)
	if err != nil {
		return nil, err
	}
	if len(res.Results) == 0 {
		return &domain.ReasoningResult{
			Answer: "I couldn't find any relevant memories to reason from.", Why: "No results found in initial search.",
			BasedOn: []uuid.UUID{}, Paths: [][]uuid.UUID{},
		}, nil
	}
	top := res.Results[0]
	topID := uuid.MustParse(top.MemoryID)
	if !complex {
		return &domain.ReasoningResult{
			Answer: top.Content, Confidence: top.Score,
			BasedOn: []uuid.UUID{topID}, Paths: [][]uuid.UUID{{topID}},
			Why: fmt.Sprintf("Fast-path retrieval: found direct match with score %.2f", top.Score),
		}, nil
	}

	ids := make([]uuid.UUID, 0, len(res.Results))
	nodes := make([]chainNode, 0, len(res.Results))
	for _, r := range res.Results {
		id := uuid.MustParse(r.MemoryID)
		ids = append(ids, id)
		nodes = append(nodes, chainNode{ID: id, Content: r.Content})
	}
	edges, err := e.relationsTouching(ctx, ids)
	if err != nil {
		return nil, err
	}
	walks := bfsWalks(topID, nodes, edges, 2)
	if len(walks) == 0 {
		return &domain.ReasoningResult{
			Answer: top.Content, Confidence: top.Score, BasedOn: ids, Paths: [][]uuid.UUID{{topID}},
			Why: "Direct match found in memory; no outgoing graph path found.",
		}, nil
	}
	best := walks[0]
	for _, w := range walks[1:] {
		if w.Confidence > best.Confidence {
			best = w
		}
	}
	var why strings.Builder
	fmt.Fprintf(&why, "Expanded graph from memory %s (confidence %.2f).\n", topID, best.Confidence)
	contents := make([]string, 0, len(best.Nodes))
	for _, n := range best.Nodes {
		fmt.Fprintf(&why, " -> Found connection to: %s\n", n.Content)
		contents = append(contents, n.Content)
	}
	return &domain.ReasoningResult{
		Answer:     fmt.Sprintf("Related memories along the graph path: %s.", strings.Join(contents, " | ")),
		Why:        why.String(),
		BasedOn:    ids,
		Confidence: best.Confidence,
		Paths:      [][]uuid.UUID{best.Path},
	}, nil
}

func (e *Engine) relationsTouching(ctx context.Context, ids []uuid.UUID) ([]domain.Relation, error) {
	rows, err := e.rlspool.Query(ctx, `SELECT source_memory_id, target_memory_id, relation_type, COALESCE(confidence, 1.0)::REAL
		FROM memory_relations WHERE source_memory_id = ANY($1) AND target_memory_id = ANY($1)`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []domain.Relation
	for rows.Next() {
		var r domain.Relation
		var t string
		if err := rows.Scan(&r.From, &r.To, &t, &r.Confidence); err != nil {
			return nil, err
		}
		r.Type = domain.RelationType(t)
		out = append(out, r)
	}
	return out, rows.Err()
}

// --- Conflict resolution -------------------------------------------------------

// ResolveConflict picks the more trustworthy of two memories owned by the
// agent, weighing recency, access frequency and stored confidence.
func (e *Engine) ResolveConflict(ctx context.Context, agentID string, tenantID uuid.UUID, a, b uuid.UUID) (*domain.ResolutionResult, error) {
	rows, err := e.rlspool.Query(ctx, `SELECT id, created_at, COALESCE(access_count, 0), COALESCE(confidence, 1.0)
		FROM memories WHERE id IN ($1, $2) AND agent_id = $3 AND tenant_id = $4`, a, b, agentID, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	sides := map[uuid.UUID]conflictSide{}
	for rows.Next() {
		var s conflictSide
		if err := rows.Scan(&s.ID, &s.CreatedAt, &s.Access, &s.Confidence); err != nil {
			return nil, err
		}
		sides[s.ID] = s
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sa, okA := sides[a]
	sb, okB := sides[b]
	if !okA || !okB {
		return nil, fmt.Errorf("one or both memories not found: %w", ErrNotFound)
	}
	r := resolve(sa, sb, e.now(), DefaultWeights)
	return &r, nil
}

// --- Evolution ----------------------------------------------------------------

// Bounds on source rows processed and written in one Evolve run.
const (
	maxEvolveEpisodes = 50 // episodes linked across all groups per turn
	// Chronological summaries concatenate verbatim. Keep long conversations as
	// independent sources with full confidence instead of duplicating them
	// or truncating corrections. Even a full group fits one API memory.
	summaryPrefix   = "Consolidated Summary: "
	maxEpisodeChars = (10000-len(summaryPrefix))/maxEvolveEpisodes - len("; ")
	maxEvolveFacts  = 300 // queued changes per manual run
)

// Evolve consolidates recent episodes by project and recurring lesson,
// and links contradicting profile/semantic memories with "updates"
// relations, never across two projects (ADR 0044).
func (e *Engine) Evolve(ctx context.Context, agentID string, tenantID uuid.UUID) (*domain.EvolutionResult, error) {
	return e.evolve(ctx, agentID, tenantID, maxEvolveFacts, time.Time{})
}

func (e *Engine) evolve(ctx context.Context, agentID string, tenantID uuid.UUID, limit int, linkUntil time.Time) (*domain.EvolutionResult, error) {
	ctx = db.WithRLSScope(ctx, tenantID, agentID, nil)
	var patterns []string

	tx, err := e.rlspool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	// Serialize the timer and explicit runs across server replicas.
	key := "upkeep:" + tenantID.String() + ":" + agentID
	if !linkUntil.IsZero() {
		// Another replica can drain this owner. Don't spend our tick waiting.
		var locked bool
		if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,0))`, key).Scan(&locked); err != nil {
			return nil, err
		}
		if !locked {
			return nil, nil
		}
	} else if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, key); err != nil {
		return nil, err
	}
	jobs, err := changedMemories(ctx, tx, agentID, tenantID, limit)
	if err != nil {
		return nil, err
	}
	if len(jobs) == 0 {
		return &domain.EvolutionResult{PatternsIdentified: []string{"No evolution targets identified"}, Diff: json.RawMessage(`{"involved":[]}`)}, nil
	}
	// The changed IDs select the exact project and lesson pairs to revisit.
	// Older evidence for those same pairs still counts toward the threshold.
	var changed []uuid.UUID
	for _, job := range jobs {
		if job.memory.MemoryType == domain.Episodic && job.memory.TeamID == nil {
			changed = append(changed, job.memory.ID)
			if len(changed) == maxEvolveEpisodes {
				break
			}
		}
	}
	created, involved, moreEpisodes, err := consolidateEpisodes(ctx, tx, agentID, tenantID, changed)
	if err != nil {
		return nil, err
	}
	evolved := len(involved)
	for range created {
		patterns = append(patterns, "Consolidated episodic clusters into semantic core")
	}
	if evolved > 0 && len(created) == 0 {
		patterns = append(patterns, "Linked new evidence to recurring lessons")
	}

	// The 50-row limit can split a qualifying group. Keep the episode
	// jobs queued until the next turn so a partial group is not stranded
	// when the last event for its project was in this batch.
	if moreEpisodes {
		other := jobs[:0]
		for _, job := range jobs {
			if job.memory.MemoryType != domain.Episodic || job.memory.TeamID != nil {
				other = append(other, job)
			}
		}
		jobs = other
	}
	links, err := e.linkChanged(ctx, tx, jobs, linkUntil)
	if err != nil {
		return nil, err
	}
	patterns = append(patterns, links...)

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	if len(patterns) > 0 {
		e.cache.InvalidateAgent(agentID)
	}
	if e.indexer != nil {
		for _, c := range created {
			e.indexer.Enqueue(c.id, agentID, tenantID, c.content)
		}
	}
	if len(patterns) == 0 {
		patterns = []string{"No evolution targets identified"}
	}
	diff, _ := json.Marshal(map[string]any{"involved": involved})
	return &domain.EvolutionResult{MemoriesEvolved: evolved, PatternsIdentified: patterns, Diff: diff}, nil
}

// --- Timeline -------------------------------------------------------------------

func (e *Engine) Timeline(ctx context.Context, agentID string, tenantID uuid.UUID, memoryID uuid.UUID) (*domain.MemoryTimeline, error) {
	ctx = db.WithRLSScope(ctx, tenantID, agentID, nil)
	var owned bool
	if err := e.rlspool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memories WHERE id = $1 AND agent_id = $2 AND tenant_id = $3)
		OR EXISTS (SELECT 1 FROM audit_log WHERE resource_id = $4 AND agent_id = $2 AND tenant_id = $3)`,
		memoryID, agentID, tenantID, memoryID.String()).Scan(&owned); err != nil {
		return nil, err
	}
	if !owned {
		return nil, ErrNotFound
	}
	rows, err := e.rlspool.Query(ctx, `SELECT created_at, action, COALESCE(resource_id, '') FROM audit_log
		WHERE resource_id = $1 AND tenant_id = $2 AND agent_id = $3 ORDER BY created_at ASC`, memoryID.String(), tenantID, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tl := &domain.MemoryTimeline{MemoryID: memoryID, Events: []domain.TimelineEvent{}}
	for rows.Next() {
		var ts time.Time
		var action, res string
		if err := rows.Scan(&ts, &action, &res); err != nil {
			return nil, err
		}
		tl.Events = append(tl.Events, domain.TimelineEvent{
			Timestamp: ts.UTC().Format(time.RFC3339Nano), Action: action,
			Details: "Action performed on memory " + res,
		})
	}
	return tl, rows.Err()
}

// --- Memory chain -------------------------------------------------------------

type ChainItem struct {
	MemoryID     string   `json:"memory_id"`
	Content      string   `json:"content"`
	RelationType *string  `json:"relation_type"`
	Confidence   *float32 `json:"confidence"`
}

type Chain struct {
	RootMemory      ChainItem   `json:"root_memory"`
	RelatedMemories []ChainItem `json:"related_memories"`
}

// MemoryChain returns a memory plus every memory linked to it by a relation.
func (e *Engine) MemoryChain(ctx context.Context, agentID string, tenantID uuid.UUID, id uuid.UUID) (*Chain, error) {
	ctx = db.WithRLSScope(ctx, tenantID, agentID, nil)
	var root ChainItem
	err := e.rlspool.QueryRow(ctx, `SELECT id::TEXT, content FROM memories WHERE id = $1 AND agent_id = $2 AND tenant_id = $3`,
		id, agentID, tenantID).Scan(&root.MemoryID, &root.Content)
	if err != nil {
		return nil, ErrNotFound
	}
	rows, err := e.rlspool.Query(ctx, `SELECT m.id::TEXT, m.content,
		CASE WHEN r.relation_type = 'associated' AND r.metadata->>'basis' = $4 THEN $4::text ELSE r.relation_type END,
		COALESCE(r.confidence, 1.0)::REAL
		FROM memory_relations r
		JOIN memories m ON m.id = CASE WHEN r.source_memory_id = $1 THEN r.target_memory_id ELSE r.source_memory_id END
		WHERE (r.source_memory_id = $1 OR r.target_memory_id = $1) AND r.tenant_id = $2 AND m.agent_id = $3
		ORDER BY r.created_at`, id, tenantID, agentID, possibleUpdateBasis)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	chain := &Chain{RootMemory: root, RelatedMemories: []ChainItem{}}
	for rows.Next() {
		var it ChainItem
		var rel string
		var conf float32
		if err := rows.Scan(&it.MemoryID, &it.Content, &rel, &conf); err != nil {
			return nil, err
		}
		it.RelationType, it.Confidence = &rel, &conf
		chain.RelatedMemories = append(chain.RelatedMemories, it)
	}
	return chain, rows.Err()
}

// --- Stats ----------------------------------------------------------------------

type TemporalStats struct {
	TotalMemories              int64            `json:"total_memories"`
	MemoriesToday              int64            `json:"memories_today"`
	MemoriesThisWeek           int64            `json:"memories_this_week"`
	MemoriesThisMonth          int64            `json:"memories_this_month"`
	AverageDaysBetweenMemories float64          `json:"average_days_between_memories"`
	MemoryTypesDistribution    map[string]int64 `json:"memory_types_distribution"`
}

func (e *Engine) TemporalStats(ctx context.Context, agentID string, tenantID uuid.UUID) (*TemporalStats, error) {
	ctx = db.WithRLSScope(ctx, tenantID, agentID, nil)
	st := &TemporalStats{MemoryTypesDistribution: map[string]int64{}}
	var first, last *time.Time
	err := e.rlspool.QueryRow(ctx, `SELECT COUNT(*),
			COUNT(*) FILTER (WHERE COALESCE(document_date, created_at) >= NOW() - INTERVAL '1 day'),
			COUNT(*) FILTER (WHERE COALESCE(document_date, created_at) >= NOW() - INTERVAL '7 days'),
			COUNT(*) FILTER (WHERE COALESCE(document_date, created_at) >= NOW() - INTERVAL '30 days'),
			MIN(COALESCE(document_date, created_at)), MAX(COALESCE(document_date, created_at))
		FROM memories WHERE agent_id = $1 AND tenant_id = $2`, agentID, tenantID).
		Scan(&st.TotalMemories, &st.MemoriesToday, &st.MemoriesThisWeek, &st.MemoriesThisMonth, &first, &last)
	if err != nil {
		return nil, err
	}
	if st.TotalMemories > 1 && first != nil && last != nil {
		st.AverageDaysBetweenMemories = float64(int(last.Sub(*first).Hours()/24)) / float64(st.TotalMemories)
	}
	rows, err := e.rlspool.Query(ctx, `SELECT memory_type, COUNT(*) FROM memories WHERE agent_id = $1 AND tenant_id = $2 GROUP BY memory_type`, agentID, tenantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var t string
		var n int64
		if err := rows.Scan(&t, &n); err != nil {
			return nil, err
		}
		st.MemoryTypesDistribution[t] = n
	}
	return st, rows.Err()
}

type PossibleUpdate struct {
	NewerMemoryID uuid.UUID `json:"newer_memory_id"`
	OlderMemoryID uuid.UUID `json:"older_memory_id"`
	Confidence    float32   `json:"confidence"`
}

// ConflictAnalysis summarizes recorded updates and possible updates.
type ConflictAnalysis struct {
	TotalConflicts        int64            `json:"total_conflicts"`
	UnresolvedConflicts   int64            `json:"unresolved_conflicts"`
	AvgResolutionTimeSecs float64          `json:"avg_resolution_time_sec"`
	PossibleUpdateCount   int64            `json:"possible_update_count"`
	PossibleUpdates       []PossibleUpdate `json:"possible_updates,omitempty"`
}

func (e *Engine) AnalyzeConflicts(ctx context.Context, agentID string, tenantID uuid.UUID) (*ConflictAnalysis, error) {
	ctx = db.WithRLSScope(ctx, tenantID, agentID, nil)
	var a ConflictAnalysis
	// Include candidate IDs for mee_resolve without returning memory text.
	var possible []byte
	err := e.rlspool.QueryRow(ctx, `
		WITH conflicts AS (
			SELECT r.source_memory_id, r.target_memory_id, r.created_at,
				COALESCE(r.confidence, 1.0)::REAL AS confidence,
				r.relation_type = 'associated' AS possible,
				COALESCE(s.confidence, 1.0) > 0.3 AND COALESCE(t.confidence, 1.0) > 0.3 AS trusted
			FROM memory_relations r
			JOIN memories s ON s.id = r.source_memory_id
			JOIN memories t ON t.id = r.target_memory_id
			WHERE r.created_by = $1 AND r.tenant_id = $2
			  AND (r.relation_type = 'updates' OR
			       (r.relation_type = 'associated' AND r.metadata->>'basis' = $3
			        AND s.agent_id = $1 AND t.agent_id = $1
			        AND NOT EXISTS (SELECT 1 FROM memory_relations u WHERE u.relation_type = 'updates'
			                        AND u.source_memory_id = r.source_memory_id AND u.target_memory_id = r.target_memory_id)))
		)
		SELECT COUNT(*), COUNT(*) FILTER (WHERE possible OR trusted), COUNT(*) FILTER (WHERE possible),
			(SELECT jsonb_agg(p ORDER BY p.created_at DESC, p.newer_memory_id, p.older_memory_id)
			 FROM (SELECT source_memory_id AS newer_memory_id, target_memory_id AS older_memory_id, confidence, created_at
			       FROM conflicts WHERE possible ORDER BY created_at DESC, source_memory_id, target_memory_id LIMIT 20) p)
		FROM conflicts`, agentID, tenantID, possibleUpdateBasis).
		Scan(&a.TotalConflicts, &a.UnresolvedConflicts, &a.PossibleUpdateCount, &possible)
	if err == nil && len(possible) > 0 {
		err = json.Unmarshal(possible, &a.PossibleUpdates)
	}
	return &a, err
}

// --- Result cache ---------------------------------------------------------------

// memoryRevision is scoped exactly like owner-only search. On a failed
// lookup bypass the result cache. Shared searches already bypass it.
func (e *Engine) memoryRevision(ctx context.Context, agent string, tenant uuid.UUID) (uuid.UUID, bool) {
	var rev uuid.UUID
	// This lookup touches only agent_identities, which is not RLS-protected;
	// keep it a single statement instead of opening a memory-scoped transaction.
	err := e.pool.QueryRow(ctx, `SELECT COALESCE(memory_revision, $3::uuid)
		FROM agent_identities WHERE id=$1 AND tenant_id=$2`, agent, tenant, uuid.Nil).Scan(&rev)
	return rev, err == nil
}

// ResultCache holds search responses for 5 minutes. Entries for an agent are
// dropped whenever that agent's memories change.
type ResultCache struct {
	mu      sync.Mutex
	entries *recallcache.Cache[cachedResponse]
	graphs  map[string]cachedGraph
}

// cachedGraph is a dashboard memory graph (MemoryGraph). It lives in the
// search cache so every write that invalidates an agent's search results
// (saves, deletes, edges, connector syncs) also drops its graph.
type cachedGraph struct {
	revision uuid.UUID
	graph    *GraphView
	agent    string
	expires  time.Time
}

type cachedResponse struct {
	revision uuid.UUID
	resp     *domain.SearchResponse
}

const (
	resultCacheTTL = 5 * time.Minute
	resultCacheMax = 1000
	// A graph is up to GraphViewMaxLimit memories (about 1.75 MB at 5,000) plus
	// entities, so far fewer are kept than search results: at most ~90 MB.
	graphCacheMax = 50
)

func NewResultCache() *ResultCache {
	return &ResultCache{entries: recallcache.New[cachedResponse](resultCacheMax, 64<<20, resultCacheTTL), graphs: map[string]cachedGraph{}}
}

// cacheKey must cover every SearchQuery field that changes the response.
func cacheKey(q domain.SearchQuery, tenantID uuid.UUID) string {
	anchor := ""
	if q.AnchorDate != nil {
		anchor = q.AnchorDate.UTC().Format(time.RFC3339Nano)
	}
	return fmt.Sprintf("%s\x00%s\x00%s\x00%d\x00%s\x00%s\x00%d\x00%s\x00%t\x00%t\x00%s\x00%.2f\x00%s\x00%t\x00%t\x00%d\x00%t\x00%s\x00%.4f\x00%t\x00%s",
		tenantID, q.AgentID, q.Query, q.Limit, q.MemoryType, q.Mode, q.PerSession,
		q.Order, q.ResolveContradictions, q.IncludeLedger, anchor, q.TemporalWeight,
		q.GraphMode, q.GraphRetrievalEnabled, q.AdaptiveDiversity, q.AggregatePerSession, q.MMRDiversity, q.ContextMode, q.MinSimilarity, q.QueryDecomposition, q.ProjectID)
}

func (c *ResultCache) Get(q domain.SearchQuery, tenantID uuid.UUID, revision uuid.UUID) (*domain.SearchResponse, bool) {
	key := cacheKey(q, tenantID)
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries.Get(key, time.Now())
	if !ok || e.revision != revision {
		return nil, false
	}
	return e.resp, true
}

// Bound the largest variable text fields separately from the entry count.
// This is a payload budget, not a limit on the process heap.
func responseBytes(r *domain.SearchResponse) int {
	n := 0
	if r.Ledger != nil {
		n += len(*r.Ledger)
	}
	for i := range r.Results {
		item := &r.Results[i]
		n += len(item.Content)
		if item.AssetURL != nil {
			n += len(*item.AssetURL)
		}
	}
	for _, group := range r.Contexts {
		for i := range group.Items {
			n += len(group.Items[i].Content)
		}
	}
	return n
}

func (c *ResultCache) Set(q domain.SearchQuery, tenantID uuid.UUID, r *domain.SearchResponse, revision uuid.UUID) {
	key, size := cacheKey(q, tenantID), responseBytes(r)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.entries.Set(key, q.AgentID, cachedResponse{revision: revision, resp: r}, size, time.Now())
}

func (c *ResultCache) InvalidateAgent(agentID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.entries.Invalidate(agentID)
	for k, g := range c.graphs {
		if g.agent == agentID {
			delete(c.graphs, k)
		}
	}
}

func graphCacheKey(agentID string, tenantID uuid.UUID, limit int) string {
	return fmt.Sprintf("%s\x00%s\x00%d", tenantID, agentID, limit)
}

// GetGraph returns a cached memory graph. The caller must not modify it.
func (c *ResultCache) GetGraph(agentID string, tenantID uuid.UUID, limit int, revision uuid.UUID) (*GraphView, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	g, ok := c.graphs[graphCacheKey(agentID, tenantID, limit)]
	if !ok || g.revision != revision || time.Now().After(g.expires) {
		return nil, false
	}
	return g.graph, true
}

func (c *ResultCache) SetGraph(agentID string, tenantID uuid.UUID, limit int, g *GraphView, revision uuid.UUID) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if len(c.graphs) >= graphCacheMax {
		for k, e := range c.graphs {
			if now.After(e.expires) || len(c.graphs) >= graphCacheMax {
				delete(c.graphs, k)
			}
		}
	}
	c.graphs[graphCacheKey(agentID, tenantID, limit)] = cachedGraph{revision: revision, graph: g, agent: agentID, expires: now.Add(resultCacheTTL)}
}

// Only the server-stamped author qualifies. Client metadata and the numeric
// confidence default are not evidence.
func evidence(author string) string {
	switch author {
	case "user":
		return "person"
	case "verifier":
		return "tests_passed"
	}
	return "unverified"
}

// Preserve the existing order except within contiguous exact score ties.
func preferEvidence[T float32 | float64](order []uuid.UUID, scores map[uuid.UUID]T, trusted map[uuid.UUID]bool) {
	for len(order) > 1 {
		n := 1
		for n < len(order) && scores[order[n]] == scores[order[0]] {
			n++
		}
		if n > 1 {
			sort.SliceStable(order[:n], func(i, j int) bool { return trusted[order[i]] && !trusted[order[j]] })
		}
		order = order[n:]
	}
}
