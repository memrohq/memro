// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/memrohq/memro/server/extension"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/extract"
	"github.com/memrohq/memro/server/internal/hooks"
	"github.com/memrohq/memro/server/internal/metrics"
	"github.com/memrohq/memro/server/internal/store"
)

const maxContentChars = 10_000

func (s *Server) audit(r *http.Request, a Agent, action string, resourceID *string) {
	s.auditChange(r, a, action, resourceID, nil, nil, "")
}

// auditChange writes an audit row with who acted, through what, the content
// before and after, and why (ADR 0032).
func (s *Server) auditChange(r *http.Request, a Agent, action string, resourceID *string, before, after any, reason string) {
	if resourceID != nil {
		clean := redactAuditText(*resourceID)
		resourceID = &clean
	}
	before = redactSecretValue(before)
	after = redactSecretValue(after)
	reason = redactAuditText(reason)
	if err := s.store.Record(r.Context(), s.auditRecord(r, a, action, resourceID, before, after, reason)); err != nil {
		slog.Error("audit log write failed", "action", action, "err", err)
	}
}

func (s *Server) auditRecord(r *http.Request, a Agent, action string, resourceID *string, before, after any, reason string) store.AuditRecord {
	ip := s.clientIP(r)
	return store.AuditRecord{AgentID: a.ID, TenantID: a.TenantID, Action: action, ResourceID: resourceID, IP: &ip,
		ActorType: authorType(a), Source: requestSource(r, a), Before: before, After: after, Reason: reason,
		RequestID: r.Header.Get("X-Request-Id"), Trust: trustLevel(a)}
}

var reSource = regexp.MustCompile(`^[a-z0-9][a-z0-9:/._-]{0,39}$`)

// requestSource names where a write came from: the X-Memro-Source header sent
// by the MCP server and SDKs ("mcp", "sdk-python/0.2.1"), else "dashboard" for
// browser sessions, else "api".
func requestSource(r *http.Request, a Agent) string {
	if v := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Memro-Source"))); reSource.MatchString(v) {
		return v
	}
	if a.Via == "session" {
		return "dashboard"
	}
	return "api"
}

// authorType is "user" for a person in the dashboard, else "agent".
func authorType(a Agent) string {
	if a.Via == "session" {
		return "user"
	}
	return "agent"
}

// auditedMemory is what audit rows keep of a memory's state.
func auditedMemory(m *domain.Memory) map[string]any {
	return map[string]any{"content": m.Content, "memory_type": m.MemoryType, "visibility": m.Visibility, "document_date": m.DocumentDate, "event_date": m.EventDate, "valid_from": m.ValidFrom, "valid_until": m.ValidUntil, "fact_status": m.FactStatus}
}

// A display label supplied by the client, never an authentication claim.
// Never expose fallback signing keys or raw MCP transport identifiers.
var originLabel = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,40}:[a-zA-Z0-9._@-]{1,100}$`)

func safeOriginLabel(label string) string {
	if !originLabel.MatchString(label) || strings.HasPrefix(label, "key:") || strings.HasPrefix(label, "sig:") || strings.HasPrefix(label, "mcp:") || redactAuditText(label) != label {
		return ""
	}
	return label
}

func originSession(r *http.Request, a Agent, metadata json.RawMessage) string {
	var fields struct {
		Session string `json:"agent_session"`
	}
	_ = json.Unmarshal(metadata, &fields)
	label := r.Header.Get("X-Session-Id")
	if label == "" {
		label = fields.Session
	}
	if label == "" && a.AgentToken != nil {
		label = a.AgentToken.Session
	}
	if safeOriginLabel(label) == "" {
		return ""
	}
	return coordinationSession(r, a, label)
}

// stamp records where a new memory came from, unless the caller set it.
func stamp(r *http.Request, a Agent, m *domain.Memory) {
	// A promoted decision may have no safe writer label. Never substitute
	// the session that happened to finish the task.
	if m.SavedBy == "" && m.Source != workingMemorySource {
		m.SavedBy = originSession(r, a, m.Metadata)
	}
	if m.SavedBy != "" && m.SessionID == nil {
		// Match MCP's stable UUID for callers with only a window label.
		id := uuid.NewSHA1(uuid.NameSpaceURL, []byte("memro/session/"+m.SavedBy))
		m.SessionID = &id
	}
	if m.Source == "" {
		m.Source = requestSource(r, a)
	}
	if m.AuthorType == "" {
		m.AuthorType = authorType(a)
	}
}

// --- Health & stats ---------------------------------------------------------------

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	db, overall := "ok", "ok"
	if err := s.store.Ping(r.Context()); err != nil {
		slog.Error("health check DB probe failed", "err", err)
		db, overall = "error", "degraded"
	}
	vector := "unavailable"
	if db == "ok" && s.store.VectorReady(r.Context()) {
		vector = "ok"
	}
	embeddings := "disabled"
	if s.embed.Enabled() {
		embeddings = "enabled"
	}
	status := http.StatusOK
	if overall != "ok" {
		status = http.StatusServiceUnavailable
	}
	writeJSON(w, status, map[string]string{"status": overall, "db": db, "vector_store": vector, "embeddings": embeddings})
}

func (s *Server) cacheStats(w http.ResponseWriter, r *http.Request) {
	if s.embed == nil {
		writeJSON(w, http.StatusOK, map[string]any{"query_embedding_cache": map[string]any{
			"size": 0, "max_size": 0, "hits": 0, "misses": 0,
			"hit_rate_percent": "0.00%", "ttl_seconds": 3600,
		}})
		return
	}
	st := s.embed.CacheStats()
	rate := 0.0
	if total := st.Hits + st.Misses; total > 0 {
		rate = float64(st.Hits) / float64(total) * 100
	}
	writeJSON(w, http.StatusOK, map[string]any{"query_embedding_cache": map[string]any{
		"size": st.Size, "max_size": st.MaxSize, "hits": st.Hits, "misses": st.Misses,
		"hit_rate_percent": fmt.Sprintf("%.2f%%", rate), "ttl_seconds": st.TTLSeconds,
	}})
}

// --- Identity -----------------------------------------------------------------------

// identitiesPerHour limits unauthenticated agent registration per client
// address. Registering needs no account (SDK self-owned agents, ADR 0009),
// so this is what stops one address filling the table.
const identitiesPerHour = 20

func (s *Server) createIdentity(w http.ResponseWriter, r *http.Request) {
	if !s.identityLimiter.Allow(s.clientIP(r)) {
		metrics.RateLimitHits.Inc()
		httpError(w, http.StatusTooManyRequests, "Too many agents registered from this address. Try again later.")
		return
	}
	var req struct {
		PublicKey string `json:"public_key"`
		Pow       *struct {
			Timestamp int64  `json:"timestamp"`
			Nonce     string `json:"nonce"`
		} `json:"pow"`
	}
	if err := readJSON(r, &req); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if _, err := auth.ParsePublicKey(req.PublicKey); err != nil {
		httpError(w, http.StatusBadRequest, "public_key must be a hex-encoded 32-byte ed25519 key (64 hex chars)")
		return
	}
	// Proof-of-work (ADR 0013): a proof that is sent is always checked;
	// registering without one works until IdentityPowRequired is switched on.
	if req.Pow == nil {
		if s.cfg.IdentityPowRequired {
			httpError(w, http.StatusBadRequest, "A proof-of-work is required to register an agent. Update your SDK, or see GET /identity/pow.")
			return
		}
	} else if err := auth.VerifyPow(req.PublicKey, req.Pow.Timestamp, req.Pow.Nonce, s.cfg.IdentityPowBits, time.Now()); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid proof-of-work: "+err.Error()+". See GET /identity/pow.")
		return
	}
	// A public key belongs to at most one agent (ADR 0013): it cannot become
	// a new agent while it is (or was) another agent's key.
	if owner, err := s.store.KeyAgent(r.Context(), req.PublicKey); err != nil {
		httpError(w, http.StatusInternalServerError, "Database error")
		return
	} else if owner != "" && owner != req.PublicKey {
		httpError(w, http.StatusConflict, "This key belongs to another agent")
		return
	}
	if err := s.store.CreateIdentity(r.Context(), req.PublicKey, nil, domain.DefaultTenantID); err != nil {
		slog.Error("create identity", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to create identity")
		return
	}
	metrics.IdentitiesCreated.Inc()
	s.audit(r, Agent{ID: req.PublicKey, TenantID: domain.DefaultTenantID}, "identity.create", nil)
	writeJSON(w, http.StatusOK, map[string]string{"agent_id": req.PublicKey})
}

// GET /identity/pow is public: what a registration proof must look like, so
// SDKs follow the server's difficulty instead of hard-coding it.
func (s *Server) identityPow(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"algorithm":       "sha256",
		"message":         auth.PowPrefix + ":<public_key>:<timestamp>:<nonce>",
		"difficulty":      s.cfg.IdentityPowBits,
		"required":        s.cfg.IdentityPowRequired,
		"max_age_seconds": int(auth.PowMaxAge / time.Second),
		"nonce":           "1-64 letters or digits",
	})
}

// GET /identity/{id} is public: it says whether an agent is registered. Who
// owns it and its tenant are not shown (ADR 0012); an agent sees its own
// through /auth/whoami.
func (s *Server) getIdentity(w http.ResponseWriter, r *http.Request) {
	id, err := s.store.GetIdentity(r.Context(), r.PathValue("id"))
	switch {
	case err != nil:
		slog.Error("get identity", "err", err)
		httpError(w, http.StatusInternalServerError, "Internal error")
	case id == nil:
		httpError(w, http.StatusNotFound, "Identity not found")
	default:
		writeJSON(w, http.StatusOK, map[string]any{"id": id.ID, "created_at": id.CreatedAt})
	}
}

func (s *Server) deleteIdentity(w http.ResponseWriter, r *http.Request) {
	a, id := agentFrom(r), r.PathValue("id")
	if a.ID != id {
		httpError(w, http.StatusForbidden, "Agent ID mismatch")
		return
	}
	// A key leaked from a tool's config must not be able to destroy the agent
	// (ADR 0012): deleting takes a dashboard session or the agent's signature.
	if a.Via == "api_key" {
		httpError(w, http.StatusForbidden, "API keys cannot delete an agent. Sign in to the dashboard, or sign the request with the agent's private key.")
		return
	}
	if !s.removeIdentity(w, r, id) {
		return
	}
	s.audit(r, a, "identity.delete", &id)
	w.WriteHeader(http.StatusNoContent)
}

// removeIdentity deletes an agent with its memories and files, or writes the
// error and returns false.
func (s *Server) removeIdentity(w http.ResponseWriter, r *http.Request, id string) bool {
	if err := s.deleteAgentData(r.Context(), id); err != nil {
		slog.Error("delete identity", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to delete identity")
		return false
	}
	return true
}

// deleteAgentData deletes an agent with its memories, files and cache.
func (s *Server) deleteAgentData(ctx context.Context, id string) error {
	if err := s.store.DeleteIdentity(ctx, id); err != nil {
		return err
	}
	// Files are not tied to the identity by a foreign key (memories, which
	// reference them, are gone now); remove them and their bytes on disk so
	// /assets stops serving them.
	paths, err := s.store.DeleteFilesForAgent(ctx, id)
	if err != nil {
		slog.Error("delete files of deleted identity", "agent_id", id, "err", err)
	}
	for _, p := range paths {
		if err := s.files.Remove(p); err != nil {
			slog.Warn("remove file", "err", err)
		}
	}
	s.engine.Cache().InvalidateAgent(id)
	return nil
}

// --- Memories -----------------------------------------------------------------------

type createMemoryRequest struct {
	AgentID    string  `json:"agent_id"`
	Content    string  `json:"content"`
	MemoryType *string `json:"memory_type"`
	Importance *int    `json:"importance"`
	Visibility *string `json:"visibility"`
	memoryDates
	SessionID *string         `json:"session_id"`
	IsAtomic  *bool           `json:"is_atomic"`
	Metadata  json.RawMessage `json:"metadata"`
	// ProjectID is the project the memory belongs to (ADR 0044); Scope
	// "global" saves it for every project instead.
	ProjectID *string `json:"project_id"`
	Scope     string  `json:"scope"`
	// Topics a team can share by (ADR 0045 §3).
	Topics []string `json:"topics"`
}

// memoryProject is the project a new memory belongs to: the one asked for,
// unless the memory is a preference (profile memories are the user's, in
// every project) or the caller asked for global.
func memoryProject(req createMemoryRequest, t domain.MemoryType) (*string, error) {
	id, err := projectParam(req.ProjectID)
	if err != nil || id == "" || t == domain.Profile || strings.EqualFold(req.Scope, "global") {
		return nil, err
	}
	return &id, nil
}

// projectParam trims and checks a project id from a request: up to 200
// printable characters, such as "github.com/memrohq/memro".
func projectParam(p *string) (string, error) {
	if p == nil {
		return "", nil
	}
	id := strings.TrimSpace(*p)
	if utf8.RuneCountInString(id) > 200 || strings.ContainsFunc(id, unicode.IsControl) {
		return "", errors.New("project_id must be at most 200 printable characters")
	}
	return id, nil
}

// isAutoType reports a memory_type that asks the server to choose.
func isAutoType(s string) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "auto", "unknown":
		return true
	}
	return false
}

func (s *Server) createMemory(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	var req struct {
		createMemoryRequest
		TestTaskID string `json:"test_task_id"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.AgentID != "" && req.AgentID != a.ID {
		httpError(w, http.StatusForbidden, "agent_id does not match authenticated identity")
		return
	}
	if strings.TrimSpace(req.Content) == "" {
		httpError(w, http.StatusBadRequest, "content cannot be empty")
		return
	}
	if utf8.RuneCountInString(req.Content) > maxContentChars {
		httpError(w, http.StatusBadRequest, "content exceeds 10,000 character limit")
		return
	}

	// A valid type from the caller always wins; the classifier only fills in
	// when none was given.
	memType := domain.MemoryType("")
	if req.MemoryType == nil || isAutoType(*req.MemoryType) {
		memType = engine.Classify(req.Content)[0].Type
	} else if t, ok := domain.ParseMemoryType(*req.MemoryType); ok {
		memType = t
	} else {
		httpError(w, http.StatusBadRequest, fmt.Sprintf("Invalid memory_type: '%s'", *req.MemoryType))
		return
	}
	vis := domain.Private
	if req.Visibility != nil && *req.Visibility != "" {
		v, ok := domain.ParseVisibility(*req.Visibility)
		if !ok {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("Invalid visibility: '%s'", *req.Visibility))
			return
		}
		vis = v
	}

	now := time.Now().UTC()
	m := &domain.Memory{
		ID: uuid.New(), AgentID: a.ID, TenantID: a.TenantID, Content: req.Content,
		MemoryType: memType, Visibility: vis, CreatedAt: now, DocumentDate: now, LastAccessedAt: now,
		Confidence: 1, EntityTags: extract.Entities(req.Content), RelationshipTypes: []string{},
		Metadata: req.Metadata,
	}
	if err := m.SetImportance(req.Importance, false); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := req.memoryDates.apply(m, nil); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}

	if req.SessionID != nil {
		if sid, err := uuid.Parse(*req.SessionID); err == nil {
			m.SessionID = &sid
		}
	}
	if req.IsAtomic != nil {
		m.IsAtomic = *req.IsAtomic
	}
	project, err := memoryProject(req.createMemoryRequest, memType)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	m.ProjectID = project
	if m.Topics, err = memoryTopics(req.Topics); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if m.IsSkill() {
		httpError(w, http.StatusBadRequest, "Save a skill through PUT /skills/{name}")
		return
	}
	m.TeamID = a.teamFor(m)
	if req.TestTaskID != "" {
		ta, ok := s.taskAgent(w, r, a)
		if !ok || !s.taskReadAllowed(w, ta) {
			return
		}
		task, err := s.store.GetTask(r.Context(), coordinationScope(ta), req.TestTaskID)
		if errors.Is(err, store.ErrTaskNotFound) {
			httpError(w, 404, "task not found")
			return
		}
		if err != nil {
			taskInternalError(w, "Failed to read test evidence", err)
			return
		}
		if !task.VerifiesTestSummary(m.Content) {
			httpError(w, 400, "content must match the trusted passing test summary")
			return
		}
		m.AuthorType = "verifier"
	}
	saved, ok := s.saveMemory(w, r, a, m, "memory.create")
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

// An offline save already has a random ID before its first upload. Derive a
// server ID per owner and payload, independent of batch boundaries. The caller
// cannot choose an arbitrary database ID or collide with another account.
func offlineImportID(a Agent, req createMemoryRequest) (uuid.UUID, bool) {
	var origin struct {
		Source string    `json:"source"`
		ID     uuid.UUID `json:"offline_id"`
	}
	if json.Unmarshal(req.Metadata, &origin) != nil || origin.Source != "offline" || origin.ID == uuid.Nil {
		return uuid.Nil, false
	}
	data, err := json.Marshal([]any{"memro-offline-v1", a.ID, req})
	if err != nil {
		return uuid.Nil, false
	}
	return uuid.NewHash(sha256.New(), a.TenantID, data, 8), true
}

func (s *Server) createMemoriesBatch(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	b := bytes.TrimSpace(body(r))
	if len(b) == 0 {
		httpError(w, http.StatusBadRequest, "request body cannot be empty")
		return
	}

	var items []createMemoryRequest
	if b[0] == '[' {
		if err := decodeJSON(b, &items); err != nil {
			httpError(w, http.StatusBadRequest, "Invalid JSON array: "+err.Error())
			return
		}
	} else {
		var wrapper struct {
			Memories []createMemoryRequest `json:"memories"`
			Items    []createMemoryRequest `json:"items"`
		}
		if err := decodeJSON(b, &wrapper); err != nil {
			httpError(w, http.StatusBadRequest, "Invalid JSON: "+err.Error())
			return
		}
		if len(wrapper.Memories) > 0 {
			items = wrapper.Memories
		} else {
			items = wrapper.Items
		}
	}

	if len(items) == 0 {
		httpError(w, http.StatusBadRequest, "batch cannot be empty")
		return
	}
	if len(items) > 500 {
		httpError(w, http.StatusBadRequest, "batch exceeds limit of 500 memories")
		return
	}

	now := time.Now().UTC()
	memories := make([]*domain.Memory, len(items))
	var totalTokens int64
	var offlineIDs []uuid.UUID

	for i, req := range items {
		if req.AgentID != "" && req.AgentID != a.ID {
			httpError(w, http.StatusForbidden, fmt.Sprintf("item %d: agent_id does not match authenticated identity", i))
			return
		}
		if strings.TrimSpace(req.Content) == "" {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("item %d: content cannot be empty", i))
			return
		}
		if utf8.RuneCountInString(req.Content) > maxContentChars {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("item %d: content exceeds 10,000 character limit", i))
			return
		}

		memType := domain.MemoryType("")
		if req.MemoryType == nil || isAutoType(*req.MemoryType) {
			memType = engine.Classify(req.Content)[0].Type
		} else if t, ok := domain.ParseMemoryType(*req.MemoryType); ok {
			memType = t
		} else {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("item %d: invalid memory_type: '%s'", i, *req.MemoryType))
			return
		}

		vis := domain.Private
		if req.Visibility != nil && *req.Visibility != "" {
			v, ok := domain.ParseVisibility(*req.Visibility)
			if !ok {
				httpError(w, http.StatusBadRequest, fmt.Sprintf("item %d: invalid visibility: '%s'", i, *req.Visibility))
				return
			}
			vis = v
		}

		m := &domain.Memory{
			ID: uuid.New(), AgentID: a.ID, TenantID: a.TenantID, Content: req.Content,
			MemoryType: memType, Visibility: vis, CreatedAt: now, DocumentDate: now, LastAccessedAt: now,
			Confidence: 1, EntityTags: extract.Entities(req.Content), RelationshipTypes: []string{},
			Metadata: req.Metadata,
		}

		if err := m.SetImportance(req.Importance, false); err != nil {
			httpError(w, http.StatusBadRequest, err.Error())
			return
		}
		if err := req.memoryDates.apply(m, nil); err != nil {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("item %d: %v", i, err))
			return
		}

		if req.SessionID != nil {
			if sid, err := uuid.Parse(*req.SessionID); err == nil {
				m.SessionID = &sid
			} else {
				httpError(w, http.StatusBadRequest, fmt.Sprintf("item %d: invalid session_id (must be UUID): %v", i, err))
				return
			}
		}

		if req.IsAtomic != nil {
			m.IsAtomic = *req.IsAtomic
		}
		project, err := memoryProject(req, memType)
		if err != nil {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("item %d: %v", i, err))
			return
		}
		m.ProjectID = project
		if m.Topics, err = memoryTopics(req.Topics); err != nil {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("item %d: %v", i, err))
			return
		}
		if m.IsSkill() {
			httpError(w, http.StatusBadRequest, "Save a skill through PUT /skills/{name}")
			return
		}
		m.TeamID = a.teamFor(m)

		if id, ok := offlineImportID(a, req); ok {
			m.ID = id
			offlineIDs = append(offlineIDs, id)
		}
		memories[i] = m
		totalTokens += extension.EstimateTokens(m.Content)
	}

	// Preserve response order but never bill, index, audit or notify a replay.
	receipts := memories
	if len(offlineIDs) > 0 {
		known, err := s.store.ImportedMemories(r.Context(), a.ID, a.TenantID, offlineIDs)
		if err != nil {
			taskInternalError(w, "Failed to check offline imports", err)
			return
		}
		memories = make([]*domain.Memory, 0, len(receipts))
		for i, m := range receipts {
			if prior, ok := known[m.ID]; ok {
				receipts[i] = prior
				totalTokens -= extension.EstimateTokens(m.Content)
				continue
			}
			known[m.ID] = m
			memories = append(memories, m)
		}
		if len(memories) == 0 {
			batchReceipt(w, receipts)
			return
		}
	}

	if !s.allowWrite(w, r, a, len(memories)) {
		return
	}
	if !s.gate(w, r, a, extension.MetricStoredTokens, totalTokens) {
		return
	}

	// Session neighbors use created_at, which PostgreSQL stores to microseconds.
	// Preserve the input order even on clocks with coarser resolution. Keep
	// document and event dates intact: turn order is not evidence of recency.
	var previous time.Time
	for _, m := range memories {
		stamp(r, a, m)
		if m.SessionID != nil {
			created := time.Now().UTC().Truncate(time.Microsecond)
			if !created.After(previous) {
				created = previous.Add(time.Microsecond)
			}
			m.CreatedAt, m.LastAccessedAt, previous = created, created, created
		}
	}
	var insertErr error
	if len(offlineIDs) == 0 {
		insertErr = s.store.InsertMemories(r.Context(), memories)
	} else {
		memories, insertErr = s.store.InsertImportedMemories(r.Context(), memories)
		if insertErr == nil && len(memories) == 0 {
			batchReceipt(w, receipts)
			return
		}
		totalTokens = 0
		for _, m := range memories {
			totalTokens += extension.EstimateTokens(m.Content)
		}
	}
	if err := insertErr; err != nil {
		slog.Error("store batch memories", "err", err, "count", len(memories))
		httpError(w, http.StatusInternalServerError, "Failed to store batch memories")
		return
	}

	// Batch saves link like single saves (ADR 0023, #125), within one overall
	// budget so a large batch can't hold the request; any past it stay unlinked.
	if s.cfg.GraphWriteEdges || s.cfg.MemoryUpdateDetection {
		linkCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		for _, m := range memories {
			if linkCtx.Err() != nil {
				break
			}
			s.engine.LinkOnSave(linkCtx, m, engine.LinkerConfig{
				Enabled: true, UpdatesOnly: !s.cfg.GraphWriteEdges, Timeout: 200 * time.Millisecond, MaxTags: 5, MaxCandidates: 8,
			})
		}
		cancel()
	}
	for _, m := range memories {
		s.indexer.Enqueue(m.ID, m.AgentID, m.TenantID, m.Content)
	}
	s.engine.Cache().InvalidateAgent(a.ID)
	metrics.MemoriesCreated.Add(float64(len(memories)))
	s.recordUsage(r, a, extension.MetricMemoriesStored, int64(len(memories)))
	s.recordUsage(r, a, extension.MetricStoredTokens, totalTokens)
	s.audit(r, a, "memory.create_batch", nil)
	recs := make([]store.AuditRecord, len(memories))
	for i, m := range memories {
		id := m.ID.String()
		recs[i] = s.auditRecord(r, a, "memory.create", &id, nil, auditedMemory(m), "")
	}
	if err := s.store.RecordMany(r.Context(), recs); err != nil {
		slog.Error("audit log write failed", "action", "memory.create", "err", err)
	}

	if urls, err := s.store.GetHooks(r.Context(), a.ID, "memory_created"); err == nil && len(urls) > 0 {
		for _, m := range memories {
			hooks.Notify(urls, "memory_created", map[string]any{
				"event": "memory_created", "memory_id": m.ID, "agent_id": m.AgentID,
				"content": m.Content, "memory_type": m.MemoryType,
			})
		}
	}

	batchReceipt(w, receipts)
}

func batchReceipt(w http.ResponseWriter, memories []*domain.Memory) {
	ids := make([]uuid.UUID, len(memories))
	for i, m := range memories {
		ids[i] = m.ID
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ids":      ids,
		"count":    len(ids),
		"memories": memories,
	})
}

// prepareMemory applies the same quota and provenance rules to creates
// and corrections before either transaction starts.
func (s *Server) prepareMemory(w http.ResponseWriter, r *http.Request, a Agent, m *domain.Memory) bool {
	return s.prepareMemoryGrowth(w, r, a, m, 1)
}

func (s *Server) prepareMemoryGrowth(w http.ResponseWriter, r *http.Request, a Agent, m *domain.Memory, growth int) bool {
	if !s.allowWrite(w, r, a, growth) {
		return false
	}
	if !s.gate(w, r, a, extension.MetricStoredTokens, extension.EstimateTokens(m.Content)) {
		return false
	}
	if m.EntityTags == nil {
		m.EntityTags = extract.Entities(m.Content)
	}
	stamp(r, a, m)
	return true
}

// saveMemory enforces the soft cap, stores m, queues it for embedding and
// fires side effects. It writes the error response and returns false on failure.
func (s *Server) saveMemory(w http.ResponseWriter, r *http.Request, a Agent, m *domain.Memory, action string) (*domain.Memory, bool) {
	ctx := r.Context()
	// Duplicate checks run before prepareMemory stamps the owner and provenance.
	// RLS still needs the authenticated owner scope for this preflight read.
	m.AgentID, m.TenantID = a.ID, a.TenantID
	duplicate, err := s.store.FindDuplicateMemory(ctx, m)
	if err != nil {
		slog.Error("check duplicate memory", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to check for duplicate memories")
		return nil, false
	}
	if duplicate != nil {
		duplicate.Deduplicated = true
		return duplicate, true
	}
	if !s.prepareMemory(w, r, a, m) {
		return nil, false
	}
	if err := s.store.InsertMemory(ctx, m); err != nil {
		// A concurrent finisher can win after the task decision lookup.
		// Only the insert winner may enqueue, charge, audit or notify.
		var pgErr *pgconn.PgError
		if action == "memory.promote" && errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "memories_pkey" {
			if existing, lookupErr := s.store.GetMemory(ctx, m.ID, a.ID, a.TenantID); lookupErr == nil && existing != nil {
				existing.Deduplicated = true
				return existing, true
			}
		}
		slog.Error("store memory", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to store memory")
		return nil, false
	}
	s.afterMemoryCreated(r, a, m, action)
	return m, true
}

// allowWrite asks the quota policy whether the agent may add n memories and
// writes the error response when it may not.
func (s *Server) allowWrite(w http.ResponseWriter, r *http.Request, a Agent, n int) bool {
	current, err := s.store.CountMemories(r.Context(), a.ID, a.TenantID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to store memory")
		return false
	}
	// An organisation's plan replaces the unclaimed cap and the quota policy
	// (ADR 0028): end users of a tenant key are never claimed.
	if ok, set := s.allowWriteUnderPlan(w, r, a); set {
		return ok
	}
	if max := s.cfg.UnclaimedMaxMemories; a.UserID == nil && max > 0 && current+n > max && !s.exemptFromUnclaimedCaps(r, a) {
		httpError(w, http.StatusForbidden, fmt.Sprintf("Unclaimed agents can store up to %d memories. Ask your person to claim this agent to lift the limit.", max)+s.unclaimedCapHint(a))
		return false
	}
	quotaCurrent := current
	if limit, ok := s.memoryCapOverride(r, a); ok {
		if limit > 0 && current+n > limit {
			httpError(w, http.StatusForbidden, fmt.Sprintf("Memory cap reached (%d/agent). Remove an old memory or ask the account owner to raise the limit.", limit))
			return false
		}
		// The override replaces only the count cap; the policy's other limits
		// (for example a plan's storage) still apply.
		quotaCurrent = 0
	}
	if err := s.quota.AllowMemoryWrite(r.Context(), a.TenantID, a.ID, quotaCurrent, n); err != nil {
		if errors.Is(err, extension.ErrQuotaExceeded) {
			httpError(w, http.StatusForbidden, err.Error())
		} else {
			slog.Error("quota check", "err", err)
			httpError(w, http.StatusInternalServerError, "Failed to check quota")
		}
		return false
	}
	return true
}

// exemptFromUnclaimedCaps asks the quota policy, if it implements
// extension.UnclaimedCapExemption, whether the agent skips the unclaimed caps.
func (s *Server) exemptFromUnclaimedCaps(r *http.Request, a Agent) bool {
	ex, ok := s.quota.(extension.UnclaimedCapExemption)
	return ok && ex.ExemptFromUnclaimedCaps(r.Context(), a.TenantID, a.ID)
}

// unclaimedCapHint is UNCLAIMED_CAP_HINT with {agent_id} filled in, for
// example how to buy a plan on Memro Cloud.
func (s *Server) unclaimedCapHint(a Agent) string {
	if s.cfg.UnclaimedCapHint == "" {
		return ""
	}
	return " " + strings.ReplaceAll(s.cfg.UnclaimedCapHint, "{agent_id}", a.ID)
}

// gate asks the quota policy, if it implements extension.UsageGate, whether
// the caller may use amount of metric. It writes the error response (403
// with the policy's message) and returns false when not.
func (s *Server) gate(w http.ResponseWriter, r *http.Request, a Agent, metric string, amount int64) bool {
	if ok, set := s.gatePlan(w, r, a, metric, amount); set {
		return ok
	}
	if max := s.cfg.UnclaimedMaxFileBytes; metric == extension.MetricIngestBytes && a.UserID == nil && max > 0 && amount > 0 {
		used, err := s.store.FileBytes(r.Context(), a.ID)
		if err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to check usage limits")
			return false
		}
		if used+amount > max && !s.exemptFromUnclaimedCaps(r, a) {
			httpError(w, http.StatusForbidden, fmt.Sprintf("Unclaimed agents can store up to %d MB of files. Ask your person to claim this agent to lift the limit.", max/1_000_000)+s.unclaimedCapHint(a))
			return false
		}
	}
	g, ok := s.quota.(extension.UsageGate)
	if !ok || amount <= 0 {
		return true
	}
	if err := g.AllowUsage(r.Context(), a.TenantID, a.ID, metric, amount); err != nil {
		if errors.Is(err, extension.ErrQuotaExceeded) {
			httpError(w, http.StatusForbidden, err.Error())
		} else {
			slog.Error("usage gate", "metric", metric, "err", err)
			httpError(w, http.StatusInternalServerError, "Failed to check usage limits")
		}
		return false
	}
	return true
}

func (s *Server) recordUsage(r *http.Request, a Agent, metric string, value int64) {
	if err := s.meter.Record(r.Context(), extension.UsageEvent{TenantID: a.TenantID, AgentID: a.ID, Metric: metric, Value: value}); err != nil {
		slog.Warn("record usage", "metric", metric, "err", err)
	}
}

func (s *Server) afterMemoryCreated(r *http.Request, a Agent, m *domain.Memory, action string) {
	if s.cfg.GraphWriteEdges || s.cfg.MemoryUpdateDetection {
		s.engine.LinkOnSave(r.Context(), m, engine.LinkerConfig{
			Enabled:       true,
			UpdatesOnly:   !s.cfg.GraphWriteEdges,
			Timeout:       200 * time.Millisecond,
			MaxTags:       5,
			MaxCandidates: 8,
		})
	}
	s.indexer.Enqueue(m.ID, m.AgentID, m.TenantID, m.Content)
	s.engine.Cache().InvalidateAgent(a.ID)
	metrics.MemoriesCreated.Inc()
	id := m.ID.String()
	s.auditChange(r, a, action, &id, nil, auditedMemory(m), "")
	s.recordUsage(r, a, extension.MetricMemoriesStored, 1)
	s.recordUsage(r, a, extension.MetricStoredTokens, extension.EstimateTokens(m.Content))
	if urls, err := s.store.GetHooks(r.Context(), a.ID, "memory_created"); err == nil {
		hooks.Notify(urls, "memory_created", map[string]any{
			"event": "memory_created", "memory_id": m.ID, "agent_id": m.AgentID,
			"content": m.Content, "memory_type": m.MemoryType,
		})
	}
}

func (s *Server) listMemories(w http.ResponseWriter, r *http.Request) {
	a, agentID := agentFrom(r), r.PathValue("agent_id")
	if a.ID != agentID {
		httpError(w, http.StatusForbidden, "Agent ID mismatch")
		return
	}
	q := r.URL.Query()
	limit := 100
	if v, err := strconv.Atoi(q.Get("limit")); err == nil && v > 0 {
		limit = min(v, 100)
	}
	projectRaw := q.Get("project_id")
	project, err := projectParam(&projectRaw)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	var mems []domain.Memory
	if v := q.Get("as_of"); v != "" {
		asOf, perr := time.Parse(time.RFC3339, v)
		if perr != nil {
			httpError(w, http.StatusBadRequest, "as_of must be an RFC 3339 time")
			return
		}
		mems, err = s.store.ListMemoriesAsOf(r.Context(), agentID, a.TenantID, q.Get("memory_type"), q.Get("visibility"), project, asOf, limit)
	} else {
		mems, err = s.store.ListMemories(r.Context(), agentID, a.TenantID, q.Get("memory_type"), q.Get("visibility"), project, limit, a.readTeam())
	}
	if err != nil {
		slog.Error("list memories", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to retrieve memories")
		return
	}
	writeJSON(w, http.StatusOK, mems)
}

// GET /rules?repo=… lists the rules the memory hooks saved for a repo, so the
// prompt hook can show all of them, not the top 20 of a keyword search (ADR 0035).
func (s *Server) listRules(w http.ResponseWriter, r *http.Request) {
	a, repo := agentFrom(r), r.URL.Query().Get("repo")
	if repo == "" {
		httpError(w, http.StatusBadRequest, "repo is required")
		return
	}
	// 200 rules is about 5,000 tokens at every prompt.
	mems, err := s.store.ListRules(r.Context(), a.ID, a.TenantID, repo, 200, a.readTeam())
	if err != nil {
		slog.Error("list rules", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to retrieve rules")
		return
	}
	writeJSON(w, http.StatusOK, mems)
}

// DELETE /memory/{id}[?reason=…] archives the memory: it leaves search and
// listings but can be restored. ?purge=true removes it for good, with its
// archived copy and the content kept in its audit history (privacy requests).
func (s *Server) deleteMemory(w http.ResponseWriter, r *http.Request) {
	a, raw := agentFrom(r), r.PathValue("id")
	id, err := uuid.Parse(raw)
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid memory ID format")
		return
	}
	archivedBy := a.ID
	a = s.memoryOwner(r, a, id) // an owner or admin may delete a teammate's shared memory
	reason := r.URL.Query().Get("reason")
	purge, _ := strconv.ParseBool(r.URL.Query().Get("purge"))
	var (
		ok     bool
		fileID *uuid.UUID
		before map[string]any
	)
	if purge {
		ok, fileID, err = s.store.PurgeMemory(r.Context(), id, a.ID, a.TenantID)
	} else {
		var row json.RawMessage
		row, fileID, err = s.store.ArchiveMemory(r.Context(), id, a.ID, a.TenantID, archivedBy, reason)
		if ok = row != nil; ok {
			var m domain.Memory
			if json.Unmarshal(row, &m) == nil {
				before = auditedMemory(&m)
			}
		}
	}
	if ok && purge && fileID != nil {
		// The file goes with the last memory made from it; archived memories keep theirs.
		if path, err := s.store.DeleteOrphanFile(r.Context(), *fileID, a.ID, a.TenantID); err != nil {
			slog.Warn("delete orphan file", "err", err)
		} else if path != "" {
			if err := s.files.Remove(path); err != nil {
				slog.Warn("remove file", "err", err)
			}
		}
	}
	switch {
	case err != nil:
		slog.Error("delete memory", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to delete memory")
	case !ok:
		httpError(w, http.StatusNotFound, "Memory not found")
	default:
		s.engine.Cache().InvalidateAgent(a.ID)
		metrics.MemoriesDeleted.Inc()
		if purge {
			s.auditChange(r, a, "memory.purge", &raw, nil, nil, reason)
		} else {
			s.auditChange(r, a, "memory.delete", &raw, before, nil, reason)
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

// PUT /memory/{id} {"content", "reason", "memory_type"?} replaces a memory
// with a corrected version (ADR 0032). The new memory keeps the old one's type,
// visibility, session and dates unless given; the old one is archived, and
// both histories record the change.
func (s *Server) updateMemory(w http.ResponseWriter, r *http.Request) {
	a, raw := agentFrom(r), r.PathValue("id")
	id, err := uuid.Parse(raw)
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid memory ID format")
		return
	}
	var req struct {
		memoryDates
		Content    string  `json:"content"`
		Reason     string  `json:"reason"`
		MemoryType *string `json:"memory_type"`
		Importance *int    `json:"importance"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if strings.TrimSpace(req.Content) == "" {
		httpError(w, http.StatusBadRequest, "content cannot be empty")
		return
	}
	if utf8.RuneCountInString(req.Content) > maxContentChars {
		httpError(w, http.StatusBadRequest, "content exceeds 10,000 character limit")
		return
	}
	a = s.memoryOwner(r, a, id) // an owner or admin may edit a teammate's shared memory
	old, err := s.store.GetMemory(r.Context(), id, a.ID, a.TenantID)
	if err != nil {
		slog.Error("get memory", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to load memory")
		return
	}
	if old == nil {
		httpError(w, http.StatusNotFound, "Memory not found")
		return
	}
	memType := old.MemoryType
	if req.MemoryType != nil && !isAutoType(*req.MemoryType) {
		t, ok := domain.ParseMemoryType(*req.MemoryType)
		if !ok {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("Invalid memory_type: '%s'", *req.MemoryType))
			return
		}
		memType = t
	}
	now := time.Now().UTC()
	m := &domain.Memory{
		ID: uuid.New(), AgentID: a.ID, TenantID: a.TenantID, Content: req.Content, MemoryType: memType,
		Visibility: old.Visibility, CreatedAt: now, DocumentDate: now, LastAccessedAt: now, Confidence: 1,
		EventDate: old.EventDate, SessionID: old.SessionID, IsAtomic: old.IsAtomic,
		EntityTags: extract.Entities(req.Content), RelationshipTypes: []string{}, Metadata: old.Metadata,
		// The new version replaces the old in place: same project (ADR 0044), team and topics.
		ProjectID: old.ProjectID, TeamID: old.TeamID, Topics: old.Topics,
	}
	if err := m.SetImportance(req.Importance, true); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := req.memoryDates.apply(m, old); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !s.prepareMemory(w, r, a, m) {
		return
	}
	changed, err := s.store.ReplaceMemory(r.Context(), id, m, req.Reason)
	if err != nil {
		slog.Error("replace memory", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to replace memory")
		return
	}
	if !changed {
		httpError(w, http.StatusConflict, "Memory was changed by another request; fetch it again")
		return
	}
	// Never publish an embedding, hook or usage event for a losing write.
	s.afterMemoryCreated(r, a, m, "memory.create")
	newID := m.ID.String()
	after := auditedMemory(m)
	after["replaced_by"] = newID
	s.auditChange(r, a, "memory.update", &raw, auditedMemory(old), after, req.Reason)
	s.auditChange(r, a, "memory.replaces", &newID, auditedMemory(old), auditedMemory(m), req.Reason)
	writeJSON(w, http.StatusOK, map[string]any{"memory": m, "replaced": id})
}

// POST /memory/restore/{id} puts an archived memory back.
func (s *Server) restoreMemory(w http.ResponseWriter, r *http.Request) {
	a, raw := agentFrom(r), r.PathValue("id")
	id, err := uuid.Parse(raw)
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid memory ID format")
		return
	}
	m, err := s.store.RestoreMemory(r.Context(), id, a.ID, a.TenantID)
	switch {
	case err != nil:
		slog.Error("restore memory", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to restore memory")
	case m == nil:
		httpError(w, http.StatusNotFound, "No archived memory with that ID")
	default:
		s.indexer.Enqueue(m.ID, m.AgentID, m.TenantID, m.Content)
		s.engine.Cache().InvalidateAgent(a.ID)
		s.auditChange(r, a, "memory.restore", &raw, nil, auditedMemory(m), r.URL.Query().Get("reason"))
		writeJSON(w, http.StatusOK, m)
	}
}

// GET /memory/history/{id} lists every audited change to a memory, oldest
// first, including after it was archived or purged.
func (s *Server) memoryHistory(w http.ResponseWriter, r *http.Request) {
	a, raw := agentFrom(r), r.PathValue("id")
	id, err := uuid.Parse(raw)
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid memory ID format")
		return
	}
	entries, archived, err := s.store.MemoryHistory(r.Context(), id, a.ID, a.TenantID)
	if err != nil {
		slog.Error("memory history", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to load history")
		return
	}
	if len(entries) == 0 && !archived {
		httpError(w, http.StatusNotFound, "Memory not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"memory_id": id, "archived": archived, "history": entries})
}

func (s *Server) export(w http.ResponseWriter, r *http.Request) {
	a, agentID := agentFrom(r), r.PathValue("agent_id")
	if a.ID != agentID {
		httpError(w, http.StatusForbidden, "Agent ID mismatch")
		return
	}
	mems, err := s.store.AllMemories(r.Context(), agentID, a.TenantID)
	if err != nil {
		slog.Error("export", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to export data")
		return
	}
	s.audit(r, a, "data.export", nil)
	writeJSON(w, http.StatusOK, map[string]any{
		"agent_id": agentID, "exported_at": time.Now().UTC().Format(time.RFC3339Nano),
		"total": len(mems), "memories": mems,
	})
}

// --- Usage ----------------------------------------------------------------------------

func (s *Server) usage(w http.ResponseWriter, r *http.Request) {
	a, ctx := agentFrom(r), r.Context()
	counts, err := s.store.ActionCountsToday(ctx, a.ID)
	if err != nil {
		serverError(w, err, "Internal server error")
		return
	}
	nodes, err := s.store.CountMemories(ctx, a.ID, a.TenantID)
	if err != nil {
		serverError(w, err, "Internal server error")
		return
	}
	edges, err := s.store.CountRelationsCreatedBy(ctx, a.ID, "")
	if err != nil {
		serverError(w, err, "Internal server error")
		return
	}
	var warning *string
	limit := s.memoryLimitFor(r, a)
	if limit > 0 && nodes > limit*8/10 {
		warning = strPtr(fmt.Sprintf("Approaching memory soft cap (%d). Consider pruning.", limit))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"reason_calls": counts["mee.reason"], "deep_reason_calls": 0, "evolve_calls": counts["mee.evolve"],
		"memory_nodes": nodes, "memory_limit": limit, "graph_edges": edges, "warning": warning,
	})
}

// --- Tenants ----------------------------------------------------------------------------

type tenantResponse struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Domain    *string `json:"domain"`
	CreatedAt string  `json:"created_at"`
}

func toTenantResponse(t *domain.Tenant) tenantResponse {
	return tenantResponse{ID: t.ID.String(), Name: t.Name, Domain: t.Domain, CreatedAt: t.CreatedAt.UTC().Format(time.RFC3339Nano)}
}

// maxTenantUsageHours bounds GET /tenant/{id}/usage to 90 days.
const maxTenantUsageHours = 90 * 24

// requirePlatformAdmin allows Memro staff acting through a dashboard session
// (ADR 0012). API keys and signatures never carry admin power.
func (s *Server) requirePlatformAdmin(w http.ResponseWriter, r *http.Request, a Agent) bool {
	if a.Via != "session" || a.UserID == nil {
		httpError(w, http.StatusForbidden, "Platform admin access requires a dashboard session")
		return false
	}
	ok, err := s.store.IsPlatformAdmin(r.Context(), *a.UserID)
	if err != nil {
		slog.Error("platform admin check", "err", err)
		httpError(w, http.StatusInternalServerError, "Database error")
		return false
	}
	if !ok {
		httpError(w, http.StatusForbidden, "Platform admin access required")
		return false
	}
	return true
}

// canReadTenant allows platform admins, and members of a dedicated tenant
// reading their own. The shared default tenant holds every self-signup user,
// so belonging to it grants nothing.
func (s *Server) canReadTenant(w http.ResponseWriter, r *http.Request, a Agent, tid uuid.UUID) bool {
	// The tenant's own keys may; its end users (X-Memro-User) act inside it but aren't it.
	if a.TenantID == tid && tid != domain.DefaultTenantID && a.EndUser == "" {
		return true
	}
	// Any member of an organisation may read it (ADR 0026).
	if a.Via == "session" && a.UserID != nil && tid != domain.DefaultTenantID {
		if role, err := s.store.TenantRole(r.Context(), tid, *a.UserID); err == nil && role != "" {
			return true
		}
	}
	return s.requirePlatformAdmin(w, r, a)
}

func (s *Server) createTenant(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r, agentFrom(r)) {
		return
	}
	var req struct {
		Name       string  `json:"name"`
		Domain     *string `json:"domain"`
		OwnerEmail string  `json:"owner_email"` // invited as the first owner (ADR 0026)
	}
	if err := decodeJSON(body(r), &req); err != nil || req.Name == "" {
		httpError(w, http.StatusBadRequest, "name is required")
		return
	}
	owner := inviteEmail(req.OwnerEmail)
	if req.OwnerEmail != "" && owner == "" {
		httpError(w, http.StatusBadRequest, "owner_email is not a valid email address")
		return
	}
	if req.Domain != nil {
		d := normDomain(*req.Domain)
		if d == "" {
			httpError(w, http.StatusBadRequest, "domain must be a company domain, e.g. example.com")
			return
		}
		req.Domain = &d
	}
	now := time.Now().UTC()
	t := &domain.Tenant{ID: uuid.New(), Name: req.Name, Domain: req.Domain, CreatedAt: now, UpdatedAt: now}
	if err := s.store.CreateTenant(r.Context(), t); err != nil {
		slog.Error("create tenant", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to create tenant")
		return
	}
	metrics.TenantsCreated.Inc()
	// Staff checked the domain themselves (ADR 0027).
	if req.Domain != nil {
		if err := s.store.AddVerifiedDomain(r.Context(), t.ID, *req.Domain); err != nil {
			slog.Error("tenant domain", "err", err)
			httpError(w, http.StatusConflict, "Tenant created, but its domain is verified by another organisation")
			return
		}
	}
	if owner == "" {
		writeJSON(w, http.StatusOK, toTenantResponse(t))
		return
	}
	invite, err := s.createInvite(r, t.ID, owner, store.RoleOwner)
	if err != nil {
		slog.Error("invite tenant owner", "err", err)
		httpError(w, http.StatusInternalServerError, "Tenant created, but inviting its owner failed; invite them from the organisation page")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tenant": toTenantResponse(t), "owner_invite": invite})
}

func (s *Server) getTenant(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	tid, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid tenant ID format")
		return
	}
	if !s.canReadTenant(w, r, a, tid) {
		return
	}
	t, err := s.store.GetTenant(r.Context(), tid)
	switch {
	case err != nil:
		httpError(w, http.StatusInternalServerError, "Failed to get tenant")
	case t == nil:
		httpError(w, http.StatusNotFound, "Tenant not found")
	default:
		writeJSON(w, http.StatusOK, toTenantResponse(t))
	}
}

func (s *Server) tenantUsage(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	tid, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid tenant ID format")
		return
	}
	if !s.canReadTenant(w, r, a, tid) {
		return
	}
	hours := 24
	if v, err := strconv.Atoi(r.URL.Query().Get("hours")); err == nil && v > 0 {
		hours = min(v, maxTenantUsageHours)
	}
	since := time.Now().Add(-time.Duration(hours) * time.Hour)
	type item struct {
		TenantID    string `json:"tenant_id"`
		Metric      string `json:"metric"`
		Value       int64  `json:"value"`
		PeriodHours int    `json:"period_hours"`
	}
	out := []item{}
	for _, m := range []string{"memories_stored", "memories_searched", "api_calls"} {
		v, err := s.store.TenantUsage(r.Context(), tid, m, since)
		if err != nil {
			slog.Warn("tenant usage", "metric", m, "err", err)
		}
		out = append(out, item{tid.String(), m, v, hours})
	}
	writeJSON(w, http.StatusOK, out)
}

// --- Hooks ------------------------------------------------------------------------------

func (s *Server) registerHook(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	var req struct {
		EventType string `json:"event_type"`
		URL       string `json:"url"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.EventType == "" || len(req.EventType) > 50 {
		httpError(w, http.StatusBadRequest, "event_type is required (max 50 characters)")
		return
	}
	if err := hooks.ValidateURL(req.URL); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.store.RegisterHook(r.Context(), a.TenantID, a.ID, a.KeyID, req.EventType, req.URL); err != nil {
		slog.Error("register hook", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to register hook")
		return
	}
	w.WriteHeader(http.StatusCreated)
}

// DELETE /hooks {"event_type": "…", "url": "…"}
func (s *Server) deleteHook(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	var req struct {
		EventType string `json:"event_type"`
		URL       string `json:"url"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	ok, err := s.store.DeleteHook(r.Context(), a.ID, req.EventType, req.URL)
	switch {
	case err != nil:
		httpError(w, http.StatusInternalServerError, "Failed to delete hook")
	case !ok:
		httpError(w, http.StatusNotFound, "Hook not found")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (s *Server) getHooks(w http.ResponseWriter, r *http.Request) {
	urls, err := s.store.GetHooks(r.Context(), agentFrom(r).ID, r.PathValue("event_type"))
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to retrieve hooks")
		return
	}
	writeJSON(w, http.StatusOK, urls)
}
