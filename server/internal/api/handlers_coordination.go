// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

// coordinationSessionsPerKey is how many sessions' worth of coordination calls
// one key may make in a window: room for about 100 agents at the full
// per-session rate, or 1000 at a tenth of it.
const coordinationSessionsPerKey = 100

func (s *Server) normalizeCoordinationResource(ctx context.Context, scopeKey, resource, repoID, repoName string) (string, string, error) {
	typed := strings.HasPrefix(resource, "agents/") || strings.HasPrefix(resource, "inbox/") || strings.HasPrefix(resource, "plans/")
	if strings.TrimSpace(repoName) == "" && strings.TrimSpace(repoID) != "" && !typed {
		var err error
		repoName, err = s.store.CoordinationRepoName(ctx, scopeKey, repoID)
		if err != nil {
			return "", "", err
		}
	}
	return store.NormalizeResourceForRepo(resource, repoID, repoName), repoName, nil
}

// coordinationSession identifies which session of an agent is acting, so two
// tools sharing one agent (Claude Code and Cursor on one account) are
// different holders: the request's session_id, else X-Session-Id, else the
// credential (API key or signing key), else the dashboard.
func coordinationSession(r *http.Request, agent Agent, fromBody string) string {
	if agent.AgentToken != nil { // the server named this agent; it can't speak as another (ADR 0055)
		return agent.AgentToken.Session
	}
	if fromBody != "" {
		return qualifyBareSession(store.NormalizeCoordinationSession(fromBody), agent)
	}
	if h := r.Header.Get("X-Session-Id"); h != "" {
		return qualifyBareSession(store.NormalizeCoordinationSession(h), agent)
	}
	return store.NormalizeCoordinationSession(credentialSession(agent))
}

// credentialSession names the credential a request authenticated with.
func credentialSession(agent Agent) string {
	switch {
	case agent.Via == "api_key" && agent.KeyID != nil:
		return "key:" + agent.KeyID.String()
	case agent.Via == "signature" && agent.SigningKey != "":
		return "sig:" + agent.SigningKey
	case agent.Via == "session":
		return "dashboard"
	}
	return store.DefaultCoordinationSession
}

// bareToolSessions are tool names older MCP clients send with no session ID.
var bareToolSessions = map[string]bool{"codex": true, "claude": true, "claude-code": true, "cursor": true, "gemini": true,
	"gemini-cli": true, "opencode": true, "antigravity": true, "windsurf": true, "vscode": true, "copilot": true, "hermes": true, "mcp": true}

// qualifyBareSession gives a bare tool name the credential it came with, so
// every old client on an account no longer shares one holder called "codex"
// (#277); IDs that already carry their own part are left as they are.
func qualifyBareSession(session string, agent Agent) string {
	if !bareToolSessions[strings.ToLower(session)] {
		return session
	}
	return strings.ToLower(session) + ":" + credentialSession(agent)
}

// coordinationScope is who sees each other's claims: the agents of a
// dedicated tenant share one scope, except a tenant's end users (ADR 0025),
// who must never see each other's claims and get one each.
func coordinationScope(a Agent) string {
	if a.teamCan(permCoordView) { // every member's agents see each other (ADR 0045 §6)
		return "team:" + a.Team.ID.String()
	}
	if a.EndUser != "" {
		return store.CoordinationScopeKey(uuid.Nil, nil, a.ID)
	}
	return store.CoordinationScopeKey(a.TenantID, a.UserID, a.ID)
}

// POST /coordination/claim
func (s *Server) coordinationClaim(w http.ResponseWriter, r *http.Request) {
	agent := agentFrom(r)
	if !s.coordWriteAllowed(w, agent) {
		return
	}
	var req struct {
		Resource   string          `json:"resource"`
		RepoID     string          `json:"repo_id"`
		RepoName   string          `json:"repo_name"`
		Intent     string          `json:"intent"`
		SessionID  string          `json:"session_id"`
		TTLSeconds int             `json:"ttl_seconds"`
		Status     json.RawMessage `json:"status"`
		// Mode (ADR 0047): exclusive (the default: one holder), shared (any
		// number, but no exclusive holder), or advisory (never blocks; tells).
		Mode string `json:"mode"`
		// File hooks report real waits themselves. A refused probe of a
		// different checkout is advisory and the edit proceeds.
		HookProbe bool `json:"hook_probe"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	scopeKey, project, resource, repoID, repoName, ok := s.coordinationProjectResource(w, r, agent, req.Resource, req.RepoID, req.RepoName)
	if !ok {
		return
	}
	req.Resource, req.RepoID, req.RepoName = resource, repoID, repoName
	if req.Resource == "" {
		httpError(w, http.StatusBadRequest, "resource is required")
		return
	}
	if req.Mode == "" {
		req.Mode = "exclusive"
	}
	if req.Mode != "exclusive" && req.Mode != "shared" && req.Mode != "advisory" {
		httpError(w, http.StatusBadRequest, `mode must be "exclusive", "shared" or "advisory"`)
		return
	}
	if req.Mode != "exclusive" && strings.HasPrefix(req.Resource, "agents/") {
		httpError(w, http.StatusBadRequest, "agent status claims are always exclusive")
		return
	}
	sessionID := coordinationSession(r, agent, req.SessionID)
	ttl := time.Duration(req.TTLSeconds) * time.Second

	if !strings.HasPrefix(req.Resource, "agents/") {
		if done := s.claimByMode(w, r, agent, scopeKey, sessionID, req.Resource, req.Mode, req.Intent, ttl, req.RepoID); done {
			return
		}
	}
	hasStatus := strings.HasPrefix(req.Resource, "agents/") && len(req.Status) > 0
	if hasStatus {
		req.Status = withTrust(req.Status, trustLevel(agent)) // the board shows it; the client can't set it
	}
	var result *store.ClaimResult
	var err error
	if hasStatus {
		result, err = s.store.ClaimAgentStatus(r.Context(), scopeKey, req.Resource, agent.ID, sessionID, req.Intent, req.Status, ttl, agent.UserID, req.RepoID)
	} else {
		result, err = s.store.ClaimLeaseForUser(r.Context(), scopeKey, req.Resource, agent.ID, sessionID, req.Intent, ttl, agent.UserID, req.RepoID)
	}
	if err != nil {
		serverError(w, err, "Failed to claim lease")
		return
	}
	if project != nil && !project.ShareIntents {
		result.Intent = ""
		result.HandoffSummary = ""
		for i := range result.Elsewhere {
			result.Elsewhere[i].Intent = ""
		}
	}
	s.audit(r, agent, "coordination.claim", &req.Resource)
	if !result.Granted && !req.HookProbe {
		s.blockedClaim(r, scopeKey, agent.ID, sessionID, req.Resource, result.HolderSession, result.HolderMode)
	}
	if result.Granted && !result.Ignored {
		if hasStatus {
			s.pushIfStatus(scopeKey, req.Resource, req.Status)
			go s.notifySymbolConflicts(scopeKey, agent.ID, sessionID, req.Status)
		}
		if len(req.Status) == 0 {
			s.pushIfWaiting(scopeKey, req.Resource, req.Intent)
		}
		s.changed(scopeKey)
		// Machines with a local coordinator hold files the cloud only sees as
		// presence, and an agent editing it anyway in another checkout leaves an
		// intent: both advisory, so the claim stands and the caller is told.
		if !strings.HasPrefix(req.Resource, "agents/") {
			if others, err := s.store.PresenceOverlapping(r.Context(), scopeKey, req.Resource, sessionID, req.RepoID, req.RepoName); err == nil {
				result.Elsewhere = append(result.Elsewhere, others...)
			}
			if others, err := s.store.IntentsOverlapping(r.Context(), scopeKey, req.Resource, sessionID); err == nil {
				result.Elsewhere = append(result.Elsewhere, others...)
			}
		}
	}
	writeJSON(w, http.StatusOK, result)
}

// POST /coordination/heartbeat
func (s *Server) coordinationHeartbeat(w http.ResponseWriter, r *http.Request) {
	agent := agentFrom(r)
	if !s.coordWriteAllowed(w, agent) {
		return
	}
	var req struct {
		Resource   string     `json:"resource"`
		RepoID     string     `json:"repo_id"`
		RepoName   string     `json:"repo_name"`
		LeaseID    *uuid.UUID `json:"lease_id"`
		SessionID  string     `json:"session_id"`
		TTLSeconds int        `json:"ttl_seconds"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	scopeKey, _, resource, repoID, repoName, ok := s.coordinationProjectResource(w, r, agent, req.Resource, req.RepoID, req.RepoName)
	if !ok {
		return
	}
	req.Resource, req.RepoID, req.RepoName = resource, repoID, repoName
	if req.Resource == "" && req.LeaseID == nil {
		httpError(w, http.StatusBadRequest, "resource or lease_id is required")
		return
	}
	ttl := time.Duration(req.TTLSeconds) * time.Second

	newExpires, err := s.store.HeartbeatLease(r.Context(), scopeKey, agent.ID, coordinationSession(r, agent, req.SessionID), req.LeaseID, req.Resource, ttl)
	if err != nil {
		if errors.Is(err, store.ErrLeaseNotFound) {
			httpError(w, http.StatusNotFound, "Active lease not found or not owned by caller")
			return
		}
		serverError(w, err, "Failed to extend lease")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"renewed":    true,
		"success":    true,
		"expires_at": newExpires,
	})
}

// POST /coordination/release
func (s *Server) coordinationRelease(w http.ResponseWriter, r *http.Request) {
	agent := agentFrom(r)
	if !s.coordWriteAllowed(w, agent) {
		return
	}
	var req struct {
		Resource  string     `json:"resource"`
		RepoID    string     `json:"repo_id"`
		RepoName  string     `json:"repo_name"`
		LeaseID   *uuid.UUID `json:"lease_id"`
		SessionID string     `json:"session_id"`
		Status    string     `json:"status"` // completed | abandoned
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	scopeKey, _, resource, repoID, repoName, ok := s.coordinationProjectResource(w, r, agent, req.Resource, req.RepoID, req.RepoName)
	if !ok {
		return
	}
	req.Resource, req.RepoID, req.RepoName = resource, repoID, repoName
	if req.Resource == "" && req.LeaseID == nil {
		httpError(w, http.StatusBadRequest, "resource or lease_id is required")
		return
	}

	held := false
	if req.Resource != "" { // a shared or advisory hold (ADR 0047) goes too
		var err error
		if held, err = s.store.ReleaseHold(r.Context(), scopeKey, req.Resource, agent.ID, coordinationSession(r, agent, req.SessionID)); err != nil {
			serverError(w, err, "Failed to release")
			return
		}
	}
	if err := s.store.ReleaseLease(r.Context(), scopeKey, agent.ID, coordinationSession(r, agent, req.SessionID), req.LeaseID, req.Resource, req.Status); err != nil && !(held && errors.Is(err, store.ErrLeaseNotFound)) {
		if errors.Is(err, store.ErrLeaseNotFound) {
			httpError(w, http.StatusNotFound, "Active lease not found or not owned by caller")
			return
		}
		serverError(w, err, "Failed to release lease")
		return
	}
	s.audit(r, agent, "coordination.release", &req.Resource)
	s.changed(scopeKey)
	writeJSON(w, http.StatusOK, map[string]any{
		"released": true,
		"resource": req.Resource,
	})
}

// POST /coordination/handoff
func (s *Server) coordinationHandoff(w http.ResponseWriter, r *http.Request) {
	agent := agentFrom(r)
	if !s.coordWriteAllowed(w, agent) {
		return
	}
	var req struct {
		Resource    string     `json:"resource"`
		RepoID      string     `json:"repo_id"`
		RepoName    string     `json:"repo_name"`
		LeaseID     *uuid.UUID `json:"lease_id"`
		SessionID   string     `json:"session_id"`
		Summary     string     `json:"summary"`
		NextAgentID string     `json:"next_agent_id"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	scopeKey, _, resource, repoID, repoName, ok := s.coordinationProjectResource(w, r, agent, req.Resource, req.RepoID, req.RepoName)
	if !ok {
		return
	}
	req.Resource, req.RepoID, req.RepoName = resource, repoID, repoName
	if req.Resource == "" && req.LeaseID == nil {
		httpError(w, http.StatusBadRequest, "resource or lease_id is required")
		return
	}
	if req.Summary == "" {
		httpError(w, http.StatusBadRequest, "summary is required for handoff")
		return
	}

	if err := s.store.HandoffLease(r.Context(), scopeKey, agent.ID, coordinationSession(r, agent, req.SessionID), req.LeaseID, req.Resource, req.Summary, req.NextAgentID); err != nil {
		if errors.Is(err, store.ErrLeaseHeldByOther) {
			httpError(w, http.StatusConflict, "Resource is held by another agent or session")
			return
		}
		if errors.Is(err, store.ErrLeaseNotFound) {
			httpError(w, http.StatusNotFound, "Active lease not found or not owned by caller")
			return
		}
		serverError(w, err, "Failed to handoff lease")
		return
	}
	s.audit(r, agent, "coordination.handoff", &req.Resource)
	s.changed(scopeKey)
	writeJSON(w, http.StatusOK, map[string]any{
		"handed_off": true,
		"resource":   req.Resource,
	})
}

// POST /coordination/check
func (s *Server) coordinationCheck(w http.ResponseWriter, r *http.Request) {
	agent := agentFrom(r)
	var req struct {
		Resource  string `json:"resource"`
		RepoID    string `json:"repo_id"`
		RepoName  string `json:"repo_name"`
		Intent    string `json:"intent"`
		SessionID string `json:"session_id"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	scopeKey, project, resource, repoID, repoName, ok := s.coordinationProjectResource(w, r, agent, req.Resource, req.RepoID, req.RepoName)
	if !ok {
		return
	}
	req.Resource, req.RepoID, req.RepoName = resource, repoID, repoName
	if req.Resource == "" {
		httpError(w, http.StatusBadRequest, "resource is required")
		return
	}

	result, err := s.store.CheckCoordination(r.Context(), scopeKey, req.Resource, agent.ID, coordinationSession(r, agent, req.SessionID), req.Intent)
	if err != nil {
		serverError(w, err, "Failed to check coordination")
		return
	}
	if project != nil && !project.ShareIntents && result.Details != nil {
		delete(result.Details, "reason")
	}
	writeJSON(w, http.StatusOK, result)
}

// A person can select a team. A key can only confirm its own scope.
// Check view permission before coordinationScope, which would otherwise
// choose personal storage for a team role without coordination access.
func (s *Server) coordinationReader(w http.ResponseWriter, r *http.Request) (Agent, bool) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok || !s.taskReadAllowed(w, a) {
		return Agent{}, false
	}
	if a.teamKey && a.Team == nil {
		httpError(w, http.StatusForbidden, "Team membership is required for this key")
		return Agent{}, false
	}
	if a.Via != "session" {
		id, ok := requestedTeamID(w, r)
		if !ok {
			return Agent{}, false
		}
		if id != nil && (a.Team == nil || a.Team.ID != *id) {
			httpError(w, http.StatusForbidden, "This credential cannot select another coordination scope")
			return Agent{}, false
		}
	}
	return a, true
}

// GET /coordination/active
func (s *Server) coordinationActive(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.coordinationReader(w, r)
	if !ok {
		return
	}
	prefix := r.URL.Query().Get("resource")
	if prefix == "" {
		prefix = r.URL.Query().Get("prefix")
	}

	repoID := r.URL.Query().Get("repo_id")
	if strings.HasPrefix(prefix, "inbox/") {
		repoID = ""
	}
	scopeKey, project, ok := s.coordinationProjectScope(w, r, agent, repoID)
	if !ok {
		return
	}
	if project != nil && prefix != "" {
		prefix = normalizeProjectResource(prefix, project.RepoID, store.ProjectRepoName(project.CanonicalRepo), project)
	}
	leases, intents, err := s.store.ActiveCoordination(r.Context(), scopeKey, prefix)
	if err != nil {
		serverError(w, err, "Failed to get active coordination")
		return
	}
	if agent.RunClaims != nil {
		visibleLeases := leases[:0]
		for _, lease := range leases {
			if workspaceRunResourceVisible(lease.Resource, lease.Intent, agent.RunClaims) {
				visibleLeases = append(visibleLeases, lease)
			}
		}
		leases = visibleLeases
		visibleIntents := intents[:0]
		for _, intent := range intents {
			if workspaceRunResourceVisible(intent.Resource, intent.Intent, agent.RunClaims) {
				visibleIntents = append(visibleIntents, intent)
			}
		}
		intents = visibleIntents
	}
	leases = sanitizeProjectLeases(project, leases)
	if project != nil && !project.ShareIntents {
		for i := range intents {
			intents[i].Intent = ""
		}
	}

	// Format claims for MCP / UI compatibility
	claims := make([]map[string]any, len(leases))
	for i, l := range leases {
		claims[i] = map[string]any{
			"lease_id":        l.ID,
			"agent":           l.HolderAgentID,
			"resource":        l.Resource,
			"reason":          l.Intent,
			"session_id":      l.HolderSession,
			"created_at":      l.CreatedAt,
			"heartbeat_at":    l.HeartbeatAt,
			"expires_at":      l.ExpiresAt,
			"handoff_summary": l.HandoffSummary,
			"handoff_to":      l.HandoffTo,
			"status":          l.Status,
			"parent_session":  statusParentSession(l.Status),
		}
	}

	reader := coordinationSession(r, agent, "")
	intentList := make([]map[string]any, len(intents))
	for i, it := range intents {
		intentList[i] = map[string]any{
			"id":          it.ID,
			"agent":       it.AgentID,
			"session_id":  it.Session,
			"resource":    it.Resource,
			"intent":      it.Intent,
			"created_at":  it.CreatedAt,
			"expires_at":  it.ExpiresAt,
			"from_person": it.FromPerson,
		}
		sender := it.AgentID == agent.ID && it.Session == reader
		if it.ReceiptRequested && it.Intent != "" && (sender || it.Resource == "inbox/"+reader) {
			intentList[i]["receipt_requested"] = true
			if it.ReceivedAt != nil {
				intentList[i]["received_at"] = it.ReceivedAt
			}
		}
		if it.WarningPending && it.Intent != "" {
			intentList[i]["warning_pending"] = true
			if project != nil {
				intentList[i]["warning_repo_id"] = project.RepoID
			}
		}
		if it.Mode != "" { // a shared or advisory hold (ADR 0047)
			intentList[i]["mode"] = it.Mode
		}
	}

	// Every machine's local coordinator, from its last sync (ADR 0038).
	if presence, err := s.store.FreshPresence(r.Context(), scopeKey, ""); err == nil {
		for _, p := range presence {
			if agent.RunClaims != nil && (p.RepoID != agent.RunClaims.RepoID || !workspaceRunResourceVisible(p.Resource, p.Intent, agent.RunClaims)) {
				continue
			}
			if prefix != "" && p.Resource != prefix && !strings.HasPrefix(p.Resource, prefix+"/") {
				continue
			}
			if project != nil && !project.ShareIntents {
				p.Intent = ""
				p.Status = lifecycleStatusJSON(p.Status)
			}
			claims = append(claims, map[string]any{
				"agent": "local", "machine": p.Machine, "resource": p.Resource, "reason": p.Intent,
				"session_id": p.Session, "parent_session": p.ParentSession, "created_at": p.Since, "heartbeat_at": p.UpdatedAt,
				"repo_id": p.RepoID, "sync_mode": p.SyncMode,
				"status": p.Status,
			})
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"leases":  leases,
		"claims":  claims,
		"intents": intentList,
	})
}

// GET /coordination/board includes terminal agent cards retained for seven days.
func (s *Server) coordinationBoard(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.coordinationReader(w, r)
	if !ok {
		return
	}
	scope, project, ok := s.coordinationProjectScope(w, r, agent, r.URL.Query().Get("repo_id"))
	if !ok {
		return
	}
	leases, err := s.store.RecentAgentLeases(r.Context(), scope)
	if err != nil {
		serverError(w, err, "Failed to get agent board")
		return
	}
	active, intents, err := s.store.ActiveCoordination(r.Context(), scope, "")
	if err != nil {
		serverError(w, err, "Failed to get active board")
		return
	}
	leases = sanitizeProjectLeases(project, leases)
	active = sanitizeProjectLeases(project, active)
	if project != nil && !project.ShareIntents {
		for i := range intents {
			intents[i].Intent = ""
		}
	}
	claims := make([]map[string]any, 0, len(active)+len(leases))
	for _, l := range active {
		claims = append(claims, map[string]any{"agent": l.HolderAgentID, "resource": l.Resource, "reason": l.Intent, "session_id": l.HolderSession, "parent_session": statusParentSession(l.Status), "created_at": l.CreatedAt, "heartbeat_at": l.HeartbeatAt, "status": l.Status})
	}
	presence, err := s.store.FreshPresence(r.Context(), scope, "")
	if err == nil {
		for _, p := range presence {
			if project != nil && !project.ShareIntents {
				p.Intent = ""
				p.Status = lifecycleStatusJSON(p.Status)
			}
			claims = append(claims, map[string]any{"agent": "local", "machine": p.Machine, "resource": p.Resource, "reason": p.Intent, "session_id": p.Session, "parent_session": p.ParentSession, "created_at": p.Since, "heartbeat_at": p.UpdatedAt, "status": p.Status})
		}
	}
	for _, l := range leases {
		if l.ReleasedAt == nil {
			continue
		}
		claims = append(claims, map[string]any{"agent": l.HolderAgentID, "resource": l.Resource, "reason": l.Intent, "session_id": l.HolderSession, "created_at": l.CreatedAt, "heartbeat_at": l.HeartbeatAt, "status": l.Status, "released_at": l.ReleasedAt, "release_status": l.ReleaseStatus})
	}
	stuck := s.scanStuck(r.Context(), scope, active, presence, intents)
	symbolConflicts := store.SymbolConflicts(scope, active, presence, leases)
	var teamID *uuid.UUID
	if agent.Team != nil {
		teamID = &agent.Team.ID
	}
	writeJSON(w, http.StatusOK, map[string]any{"team_id": teamID, "leases": leases, "claims": claims, "stuck": stuck, "symbol_conflicts": symbolConflicts})
}

func statusParentSession(status json.RawMessage) string {
	var value struct {
		ParentSession string `json:"parent_session"`
	}
	if json.Unmarshal(status, &value) != nil {
		return ""
	}
	return value.ParentSession
}

// POST /coordination/intent
func (s *Server) coordinationIntent(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.coordinationReader(w, r)
	if !ok || !s.coordWriteAllowed(w, agent) {
		return
	}
	var req struct {
		ReceiptRequested bool   `json:"receipt_requested"`
		Resource         string `json:"resource"`
		RepoID           string `json:"repo_id"`
		RepoName         string `json:"repo_name"`
		Intent           string `json:"intent"`
		SessionID        string `json:"session_id"`
		TTLSeconds       int    `json:"ttl_seconds"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	scopeKey, _, resource, repoID, repoName, ok := s.coordinationProjectResource(w, r, agent, req.Resource, req.RepoID, req.RepoName)
	if !ok {
		return
	}
	req.Resource, req.RepoID, req.RepoName = resource, repoID, repoName
	if req.Resource == "" || req.Intent == "" {
		httpError(w, http.StatusBadRequest, "resource and intent are required")
		return
	}
	ttl := time.Duration(req.TTLSeconds) * time.Second
	// An urgent message stops the recipient's next tool call (#366): limit how
	// many one sender can send, and audit each one.
	if strings.HasPrefix(req.Resource, "inbox/") && strings.HasPrefix(req.Intent, "URGENT: ") {
		sender := agent.ID + ":" + coordinationSession(r, agent, req.SessionID)
		if !s.urgentLimiter.Allow(sender) {
			httpError(w, http.StatusTooManyRequests, fmt.Sprintf("At most %d urgent messages an hour; send this one without --urgent", urgentMessagesPerHour))
			return
		}
		s.audit(r, agent, "coordination.urgent_message", &req.Resource)
	}

	// Only a signed-in person's message may answer a memro run agent's prompt: an agent's key could be a prompt-injected agent.
	var it *store.Intent
	var err error
	session := coordinationSession(r, agent, req.SessionID)
	if req.ReceiptRequested {
		if !strings.HasPrefix(req.Resource, "inbox/") || req.Resource == "inbox/" {
			httpError(w, http.StatusBadRequest, "receipts require an inbox message")
			return
		}
		it, err = s.store.LogTrackedMessage(r.Context(), scopeKey, req.Resource, agent.ID, session, req.Intent, ttl, agent.Via == "session")
	} else {
		it, err = s.store.LogIntent(r.Context(), scopeKey, req.Resource, agent.ID, session, req.Intent, ttl, agent.Via == "session", req.RepoID)
	}
	if err != nil {
		serverError(w, err, "Failed to log intent")
		return
	}
	s.changed(scopeKey)
	writeJSON(w, http.StatusOK, it)
}

// Only the recipient session in the account inbox can report pickup.
// Do not disclose unmatched, expired, or previously recorded IDs.
func (s *Server) coordinationMessageReceipts(w http.ResponseWriter, r *http.Request) {
	a, ok := s.coordinationReader(w, r)
	if !ok || !s.coordWriteAllowed(w, a) {
		return
	}
	var req struct {
		IDs []uuid.UUID `json:"ids"`
	}
	if err := decodeJSON(body(r), &req); err != nil || len(req.IDs) < 1 || len(req.IDs) > 50 {
		httpError(w, http.StatusBadRequest, "ids must contain 1 to 50 message UUIDs")
		return
	}
	if err := s.store.ReceiveMessages(r.Context(), coordinationScope(a), coordinationSession(r, a, ""), req.IDs); err != nil {
		serverError(w, err, "Failed to record message receipts")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// POST /coordination/warning-receipts records hook delivery, not human reads.
// Return the same response for missing, expired and already received IDs.
func (s *Server) coordinationWarningReceipts(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.coordinationReader(w, r)
	if !ok || !s.coordWriteAllowed(w, agent) {
		return
	}
	var req struct {
		IDs    []uuid.UUID `json:"ids"`
		RepoID string      `json:"repo_id"`
	}
	if err := decodeJSON(body(r), &req); err != nil || len(req.IDs) == 0 || len(req.IDs) > 50 {
		httpError(w, http.StatusBadRequest, "ids must contain 1 to 50 warning UUIDs")
		return
	}
	scope, project, ok := s.coordinationProjectScope(w, r, agent, req.RepoID)
	if !ok {
		return
	}
	if project == nil || project.ShareIntents {
		session := coordinationSession(r, agent, "")
		if err := s.store.ReceiveWarnings(r.Context(), scope, agent.ID, session, req.IDs); err != nil {
			serverError(w, err, "Failed to record warning receipts")
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// POST /coordination/conflict-notice sends one cross-worktree inbox notice per
// unordered agent pair and resource per hour and records it as a board event.
func (s *Server) coordinationConflictNotice(w http.ResponseWriter, r *http.Request) {
	agent := agentFrom(r)
	if !s.coordWriteAllowed(w, agent) {
		return
	}
	var req struct {
		Resource     string `json:"resource"`
		RepoID       string `json:"repo_id"`
		RepoName     string `json:"repo_name"`
		OtherSession string `json:"other_session"`
		Message      string `json:"message"`
		SessionID    string `json:"session_id"`
		Tool         string `json:"tool"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	session := coordinationSession(r, agent, req.SessionID)
	if req.Resource == "" || req.OtherSession == "" || req.Message == "" || req.OtherSession == session || strings.ContainsAny(req.OtherSession, `/\.`) {
		httpError(w, http.StatusBadRequest, "resource and message are required; other_session must be another session ID")
		return
	}
	if len(req.Resource) > 500 || len(req.Message) > 500 || len(req.OtherSession) > 200 || len(req.Tool) > 100 {
		httpError(w, http.StatusBadRequest, "conflict notice fields are too long")
		return
	}
	scopeKey, _, resource, repoID, repoName, ok := s.coordinationProjectResource(w, r, agent, req.Resource, req.RepoID, req.RepoName)
	if !ok {
		return
	}
	req.Resource, req.RepoID, req.RepoName = resource, repoID, repoName
	notified, err := s.store.NotifyConflictPair(r.Context(), scopeKey, agent.ID, session, req.OtherSession, req.Resource, req.Tool, req.Message)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to notify conflict pair")
		return
	}
	if notified {
		s.changed(scopeKey)
	}
	writeJSON(w, http.StatusOK, map[string]bool{"notified": notified})
}

// coordWriteAllowed refuses claims, messages and syncs from a team member whose
// role may only watch (a viewer); outside a team nothing changes.
func (s *Server) coordWriteAllowed(w http.ResponseWriter, a Agent) bool {
	if a.Team == nil || a.teamCan(permCoordClaim) {
		return true
	}
	httpError(w, http.StatusForbidden, "Your role in this team can see the agents board but not claim files or send messages")
	return false
}

// claimByMode answers shared and advisory claims (ADR 0047) itself and returns
// true; an exclusive claim returns false and goes to the lease, which refuses
// it while others hold the resource shared. Shared holds and exclusive leases
// are checked under the same per-resource lock, so they can't both pass.
func (s *Server) claimByMode(w http.ResponseWriter, r *http.Request, agent Agent, scopeKey, sessionID, resource, mode, intent string, ttl time.Duration, repoIDs ...string) bool {
	if mode == "exclusive" {
		return false
	}
	blocker, err := s.store.HoldResource(r.Context(), scopeKey, resource, agent.ID, sessionID, mode, intent, ttl, repoIDs...)
	if err != nil {
		serverError(w, err, "Failed to hold")
		return true
	}
	if blocker != nil {
		s.blockedClaim(r, scopeKey, agent.ID, sessionID, resource, blocker.Session, blocker.Mode)
		writeJSON(w, http.StatusOK, map[string]any{"granted": false, "mode": mode,
			"holder_session": blocker.Session, "holder_mode": blocker.Mode, "intent": blocker.Intent})
		return true
	}
	holders, err := s.store.ResourceHolders(r.Context(), scopeKey, resource)
	if err != nil {
		holders = nil // the hold is recorded; only the "who else" list is missing
	}
	var others []store.Holder
	for _, h := range holders {
		if !(h.AgentID == agent.ID && h.Session == sessionID) {
			others = append(others, h)
		}
	}
	s.audit(r, agent, "coordination.claim."+mode, &resource)
	s.changed(scopeKey)
	writeJSON(w, http.StatusOK, map[string]any{"granted": true, "mode": mode, "resource": resource, "holders": others})
	return true
}

// notifySymbolConflicts tells both agents, once per contract change, about the
// symbol conflicts that involve session (#290). Only a status that publishes
// symbols can create one, so other status updates skip the queries. It runs
// after the response, so status updates stay fast.
func (s *Server) notifySymbolConflicts(scope, agentID, session string, status json.RawMessage) {
	if !bytes.Contains(status, []byte(`"changed_symbols"`)) && !bytes.Contains(status, []byte(`"used_symbols"`)) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	active, _, err := s.store.ActiveCoordination(ctx, scope, "")
	if err != nil {
		return
	}
	presence, err := s.store.FreshPresence(ctx, scope, "")
	if err != nil {
		return
	}
	history, err := s.store.RecentAgentLeases(ctx, scope)
	if err != nil {
		return
	}
	for _, c := range store.SymbolConflicts(scope, active, presence, history) {
		if c.ChangedBy != session && c.UsedBy != session {
			continue
		}
		if sent, err := s.store.NotifySymbolConflict(ctx, scope, agentID, c, session); err != nil {
			slog.Warn("symbol conflict notice", "err", err)
		} else if sent {
			s.changed(scope)
		}
	}
}

// urgentMessagesPerHour caps urgent messages from one sender (#366).
const urgentMessagesPerHour = 20
