// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/extension"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/extract"
	"github.com/memrohq/memro/server/internal/metrics"
)

// queryAgent returns the agent_id query parameter, defaulting to the caller.
// Agents may only query their own memories.
func queryAgent(w http.ResponseWriter, r *http.Request, a Agent) (string, bool) {
	id := r.URL.Query().Get("agent_id")
	if id == "" {
		return a.ID, true
	}
	if id != a.ID {
		httpError(w, http.StatusForbidden, "agent_id does not match authenticated identity")
		return "", false
	}
	return id, true
}

func intParam(r *http.Request, name string, def, maxV int) int {
	v, err := strconv.Atoi(r.URL.Query().Get(name))
	if err != nil || v <= 0 {
		return def
	}
	return min(v, maxV)
}

func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	a := agentFrom(r)
	agentID, ok := queryAgent(w, r, a)
	if !ok {
		return
	}
	q := r.URL.Query()
	tokens := 0
	if q.Has("token_budget") {
		n, err := strconv.Atoi(q.Get("token_budget"))
		if err != nil || n < 16 || n > 1000000 {
			httpError(w, 400, "token_budget must be between 16 and 1000000")
			return
		}
		tokens = n
	}
	query := q.Get("query")
	if query == "" {
		httpError(w, http.StatusBadRequest, "query cannot be empty")
		return
	}
	if len(query) > 500 {
		httpError(w, http.StatusBadRequest, "query exceeds 500 character limit")
		return
	}
	mode := q.Get("mode")
	switch mode {
	case "":
		mode = "hybrid"
	case "hybrid", "semantic", "keyword":
	default:
		httpError(w, http.StatusBadRequest, "mode must be one of hybrid, semantic, keyword")
		return
	}
	order := q.Get("order")
	switch order {
	case "", "score", "chronological", "chronological_desc":
	default:
		httpError(w, http.StatusBadRequest, "order must be one of score, chronological, chronological_desc")
		return
	}
	contextMode := q.Get("context_mode")
	if contextMode != "" && contextMode != "session" {
		httpError(w, http.StatusBadRequest, "context_mode must be session when provided")
		return
	}
	resolveConflicts := true
	if _, supplied := q["resolve_conflicts"]; supplied {
		resolveConflicts, _ = strconv.ParseBool(q.Get("resolve_conflicts"))
	} else if _, supplied := q["resolve_contradictions"]; supplied {
		resolveConflicts, _ = strconv.ParseBool(q.Get("resolve_contradictions"))
	}
	includeLedger, _ := strconv.ParseBool(q.Get("include_ledger"))
	var anchorDate *time.Time
	if q.Get("anchor_date") != "" {
		anchorDate = parseTime(q.Get("anchor_date"))
	}
	var temporalWeight float32
	if twStr := q.Get("temporal_weight"); twStr != "" {
		if tw, err := strconv.ParseFloat(twStr, 32); err == nil {
			temporalWeight = float32(min(1.0, max(0.0, tw)))
		}
	}
	graphMode := q.Get("graph")
	switch graphMode {
	case "", "legacy", "bounded", "rerank", "selective":
	default:
		if s.cfg.GraphRetrieval {
			httpError(w, http.StatusBadRequest, "graph must be one of legacy, bounded, rerank, selective")
			return
		}
	}
	adaptiveDiversity := s.cfg.SearchAggregatePerSession > 0
	if adStr := q.Get("adaptive_diversity"); adStr != "" {
		adaptiveDiversity = adStr == "true" || adStr == "1"
	}
	if !s.gate(w, r, a, extension.MetricQueries, 1) {
		return
	}
	maxPerSession := s.cfg.SearchMaxPerSession
	if _, supplied := q["max_per_session"]; supplied {
		maxPerSession = perSession(q.Get("max_per_session"))
	}
	minSimilarity := s.cfg.SearchMinSimilarity
	if _, supplied := q["min_similarity"]; supplied {
		value, parseErr := strconv.ParseFloat(q.Get("min_similarity"), 32)
		if parseErr != nil || value < 0 || value > 1 {
			httpError(w, http.StatusBadRequest, "min_similarity must be between 0 and 1")
			return
		}
		minSimilarity = float32(value)
	}
	projectRaw := q.Get("project_id")
	project, err := projectParam(&projectRaw)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	var team *domain.TeamScope
	if agentID == a.ID {
		team = a.readTeam()
	}
	search := domain.SearchQuery{
		AgentID: agentID, Query: query, Limit: intParam(r, "limit", 10, 50), ProjectID: project, Team: team,
		MemoryType: q.Get("memory_type"), Mode: mode, PerSession: maxPerSession, MMRDiversity: s.cfg.SearchMMREnabled,
		ContextMode: contextMode, MinSimilarity: minSimilarity, QueryDecomposition: s.cfg.SearchDecompose,
		Order: order, ResolveContradictions: resolveConflicts, IncludeLedger: includeLedger,
		AnchorDate: anchorDate, TemporalWeight: temporalWeight,
		GraphMode: graphMode, GraphRetrievalEnabled: s.cfg.GraphRetrieval,
		AdaptiveDiversity: adaptiveDiversity, AggregatePerSession: s.cfg.SearchAggregatePerSession,
	}
	if err := readValidity(r, &search, start); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	// Check before searching so embeddings that finish during the query
	// can at worst leave a conservative "pending" indication.
	var pending bool
	if q.Get("index_status") == "true" {
		budget := time.Duration(intParam(r, "index_wait_ms", 0, 500)) * time.Millisecond
		pending, err = s.engine.WaitForIndex(r.Context(), search, a.TenantID, budget)
		if err != nil {
			slog.Error("index status", "err", err)
			httpError(w, http.StatusInternalServerError, "Failed to check search index")
			return
		}
	}
	searchCtx, timings := engine.WithTimings(r.Context())
	searchStart := time.Now()
	resp, err := s.engine.Search(searchCtx, search, a.TenantID)
	if busy(w, err) {
		return
	}
	if err != nil {
		slog.Error("search", "err", err)
		httpError(w, http.StatusInternalServerError, "Search operation failed")
		return
	}
	// Per-stage times, so a slow recall shows where it spent the time (#492).
	stages := timings.Header()
	if stages != "" {
		stages += ", "
	}
	w.Header().Set("Server-Timing", stages+fmt.Sprintf("search;dur=%.1f", float64(time.Since(searchStart).Microseconds())/1000))
	// Work on a response copy. The cached shortlist is shared by requests
	// with different budgets, and only returned IDs count as recalls.
	page := *resp
	if q.Get("explain") == "true" {
		page.Results = engine.ExplainResults(query, resp.Results)
	}
	cut := false
	if tokens > 0 {
		page.Results, cut = engine.FitRecallBudget(page.Results, tokens)
	}
	metrics.SearchesTotal.Inc()
	recordSearchOutcome(w, len(page.Results))
	s.audit(r, a, "memory.search", nil)
	s.recordUsage(r, a, extension.MetricMemoriesSearched, 1)
	s.recordUsage(r, a, extension.MetricQueries, 1)
	s.recordUsage(r, a, extension.MetricQueryTokens, extension.EstimateTokens(query))
	// Counts returned memory IDs only. Search text and prompt content are not
	// retained, and the account coordination scope separates tenants/users.
	recalled := make([]uuid.UUID, 0, len(page.Results))
	for _, result := range page.Results {
		if id, err := uuid.Parse(result.MemoryID); err == nil {
			recalled = append(recalled, id)
		}
	}
	if err := s.store.AddMemoryRecalls(r.Context(), coordinationScope(a), a.ID, recalled, time.Now()); err != nil {
		slog.Warn("record memory recalls", "err", err)
	}
	out := struct {
		domain.SearchResponse
		IndexPending     bool `json:"index_pending,omitempty"`
		SupportsValidity bool `json:"supports_validity"`
		BudgetExceeded   bool `json:"budget_exceeded,omitempty"`
	}{page, pending, true, cut}
	out.LatencyMS = time.Since(start).Milliseconds()
	writeJSON(w, http.StatusOK, out)
}

func parseTime(v string) *time.Time {
	if v == "" {
		return nil
	}
	t, err := time.Parse(time.RFC3339, v)
	if err != nil {
		return nil
	}
	return &t
}

func (s *Server) searchTemporal(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	agentID, ok := queryAgent(w, r, a)
	if !ok {
		return
	}
	q := r.URL.Query()
	if q.Get("query") == "" {
		httpError(w, http.StatusBadRequest, "query cannot be empty")
		return
	}
	projectRaw := q.Get("project_id")
	project, err := projectParam(&projectRaw)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	var filter domain.SearchQuery
	if err := readValidity(r, &filter, time.Now()); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	tq := engine.TemporalQuery{
		ValidAt: filter.ValidAt, FactStatus: filter.FactStatus,
		AgentID: agentID, Query: q.Get("query"), ProjectID: project,
		AfterDate: parseTime(q.Get("after_date")), BeforeDate: parseTime(q.Get("before_date")),
		AfterEventDate: parseTime(q.Get("after_event_date")), BeforeEventDate: parseTime(q.Get("before_event_date")),
		TemporalWeight: 0.3, Limit: intParam(r, "limit", 10, 50),
	}
	if sid, err := uuid.Parse(q.Get("session_id")); err == nil {
		tq.SessionID = &sid
	}
	if v, err := strconv.ParseBool(q.Get("atomic_only")); err == nil {
		tq.AtomicOnly = &v
	}
	if v, err := strconv.ParseFloat(q.Get("temporal_weight"), 32); err == nil {
		tq.TemporalWeight = float32(min(1, max(0, v)))
	}
	if !s.gate(w, r, a, extension.MetricQueries, 1) {
		return
	}
	tq.Team = a.readTeam()
	items, err := s.engine.TemporalSearch(r.Context(), tq, a.TenantID)
	if err != nil {
		slog.Error("temporal search", "err", err)
		httpError(w, http.StatusInternalServerError, "Temporal search failed")
		return
	}
	recalled := make([]uuid.UUID, 0, len(items))
	for _, item := range items {
		if id, err := uuid.Parse(item.MemoryID); err == nil {
			recalled = append(recalled, id)
		}
	}
	if err := s.store.AddMemoryRecalls(r.Context(), coordinationScope(a), a.ID, recalled, time.Now()); err != nil {
		slog.Warn("record temporal memory recalls", "err", err)
	}
	s.recordUsage(r, a, extension.MetricQueries, 1)
	s.recordUsage(r, a, extension.MetricQueryTokens, extension.EstimateTokens(tq.Query))
	recordSearchOutcome(w, len(items))
	writeJSON(w, http.StatusOK, map[string]any{"results": items, "total": len(items)})
}

func (s *Server) temporalStats(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	st, err := s.engine.TemporalStats(r.Context(), a.ID, a.TenantID)
	if err != nil {
		slog.Error("temporal stats", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to fetch memories")
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) analyzeConflicts(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if !s.gate(w, r, a, extension.MetricQueries, 1) {
		return
	}
	res, err := s.engine.AnalyzeConflicts(r.Context(), a.ID, a.TenantID)
	if err != nil {
		slog.Error("analyze conflicts", "err", err)
		httpError(w, http.StatusInternalServerError, "Conflict analysis failed")
		return
	}
	s.recordUsage(r, a, extension.MetricQueries, 1)
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) memoryChain(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	id, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid memory ID format")
		return
	}
	chain, err := s.engine.MemoryChain(r.Context(), a.ID, a.TenantID, id)
	if errors.Is(err, engine.ErrNotFound) {
		httpError(w, http.StatusNotFound, "Memory not found")
		return
	}
	if err != nil {
		slog.Error("memory chain", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to load memory chain")
		return
	}
	writeJSON(w, http.StatusOK, chain)
}

// memoryGraph returns the caller's newest memories as a graph for the
// dashboard's 3D view (limit, default 300, at most 1000).
func (s *Server) memoryGraph(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	g, err := s.engine.MemoryGraph(r.Context(), a.ID, a.TenantID, limit)
	if busy(w, err) {
		return
	}
	if err != nil {
		slog.Error("memory graph", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to load memory graph")
		return
	}
	writeJSON(w, http.StatusOK, g)
}

func (s *Server) generateAtoms(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	var req struct {
		Chunk   string  `json:"chunk"`
		Context *string `json:"context"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !s.gate(w, r, a, extension.MetricQueries, 1) {
		return
	}
	preview := req.Chunk
	if runes := []rune(preview); len(runes) > 100 {
		preview = string(runes[:100]) + "..."
	}
	atoms := extract.Atoms(req.Chunk)
	s.recordUsage(r, a, extension.MetricQueries, 1)
	writeJSON(w, http.StatusOK, map[string]any{"atomic_memories": atoms, "chunk_preview": preview})
}

// --- MEE (cognitive engine) -----------------------------------------------------------

func (s *Server) reason(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	var req struct {
		Query     string  `json:"query"`
		ProjectID *string `json:"project_id"`
	}
	if err := decodeJSON(body(r), &req); err != nil || req.Query == "" {
		httpError(w, http.StatusBadRequest, "query is required")
		return
	}
	project, err := projectParam(req.ProjectID)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !s.gate(w, r, a, extension.MetricQueries, 1) {
		return
	}
	s.audit(r, a, "mee.reason", nil)
	res, err := s.engine.Reason(r.Context(), a.ID, a.TenantID, req.Query, project)
	if busy(w, err) { // Reason searches too (Codex on #521)
		return
	}
	if err != nil {
		slog.Error("reason", "err", err)
		serverError(w, err, "Internal server error")
		return
	}
	s.recordUsage(r, a, extension.MetricQueries, 1)
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) resolve(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	var req struct {
		MemoryAID uuid.UUID `json:"memory_a_id"`
		MemoryBID uuid.UUID `json:"memory_b_id"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.audit(r, a, "mee.resolve", nil)
	res, err := s.engine.ResolveConflict(r.Context(), a.ID, a.TenantID, req.MemoryAID, req.MemoryBID)
	if errors.Is(err, engine.ErrNotFound) {
		httpError(w, http.StatusNotFound, err.Error())
		return
	}
	if err != nil {
		slog.Error("resolve", "err", err)
		serverError(w, err, "Internal server error")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) evolve(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	s.audit(r, a, "mee.evolve", nil)
	res, err := s.engine.Evolve(r.Context(), a.ID, a.TenantID)
	if err != nil {
		slog.Error("evolve", "err", err)
		serverError(w, err, "Internal server error")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) timeline(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	id, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid memory ID format")
		return
	}
	tl, err := s.engine.Timeline(r.Context(), a.ID, a.TenantID, id)
	if errors.Is(err, engine.ErrNotFound) {
		httpError(w, http.StatusNotFound, "Memory not found")
		return
	}
	if err != nil {
		slog.Error("timeline", "err", err)
		serverError(w, err, "Internal server error")
		return
	}
	writeJSON(w, http.StatusOK, tl)
}

// perSession reads the optional max_per_session (unset or 0: no cap).
func perSession(v string) int {
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return 0
	}
	return min(n, 50)
}

// busy answers a search that waited its whole turn for a slot (#520): 503 with
// Retry-After, so clients back off instead of piling on.
func busy(w http.ResponseWriter, err error) bool {
	if !errors.Is(err, engine.ErrBusy) {
		return false
	}
	w.Header().Set("Retry-After", "1")
	httpError(w, http.StatusServiceUnavailable, "Search is busy; retry in a second")
	return true
}
