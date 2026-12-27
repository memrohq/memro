// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/store"
)

// Agent tokens (ADR 0055): a launcher holding the person's key gets one
// token per agent it starts. The token acts as that key, but the server
// picks the agent's session name and the agent can't change it.
const agentTokenPrefix = "memro_agt_"

const (
	agentTokenDefaultTTL = 8 * time.Hour
	agentTokenMaxTTL     = 24 * time.Hour
)

var (
	agentTokenName  = regexp.MustCompile(`^[a-z][a-z0-9-]{0,30}$`)
	agentTokenLabel = regexp.MustCompile(`^[\w.@-]{0,100}$`)
)

// agentTokenRoute: what an agent needs is memory, rules and coordination.
// Keys, teams, accounts, connectors and other tokens stay with the person.
// Sync and events carry session names in the body: each must be the token's.
func agentTokenRoute(r *http.Request, raw []byte, session string) bool {
	p := r.URL.Path
	if r.Method == http.MethodPost && (p == "/coordination/sync" || p == "/coordination/events") {
		var req struct {
			Leases []struct {
				Session string `json:"session"`
			} `json:"leases"`
			Events []struct {
				Session string `json:"session"`
			} `json:"events"`
		}
		if json.Unmarshal(raw, &req) != nil {
			return false
		}
		for _, l := range req.Leases {
			if l.Session != session {
				return false
			}
		}
		for _, e := range req.Events {
			if e.Session != session {
				return false
			}
		}
		return true
	}
	for _, prefix := range []string{"/coordination/", "/memory", "/memories", "/search", "/rules", "/mee/"} {
		if p == prefix || strings.HasPrefix(p, prefix) {
			return true
		}
	}
	return r.Method == http.MethodGet && p == "/auth/whoami"
}

// POST /agent-tokens {"tool","launcher","workspace","repo","ttl_seconds"}
func (s *Server) createAgentToken(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.Via != "api_key" || a.KeyID == nil || a.AgentToken != nil || a.EndUser != "" {
		httpError(w, http.StatusForbidden, "Only a person's API key can start agents")
		return
	}
	if verifier, err := s.store.IsTaskVerifierKey(r.Context(), *a.KeyID); err != nil || verifier {
		httpError(w, http.StatusForbidden, "A task verifier key cannot start agents")
		return
	}
	var req struct {
		Tool       string `json:"tool"`
		Launcher   string `json:"launcher"`
		Workspace  string `json:"workspace"`
		Repo       string `json:"repo"`
		TTLSeconds int    `json:"ttl_seconds"`
	}
	if err := decodeJSON(body(r), &req); err != nil || !agentTokenName.MatchString(req.Tool) || !agentTokenName.MatchString(req.Launcher) ||
		!agentTokenLabel.MatchString(req.Workspace) || !agentTokenLabel.MatchString(req.Repo) {
		httpError(w, http.StatusBadRequest, "tool and launcher are lowercase names (e.g. codex, dock); workspace and repo are up to 100 letters, digits or . _ - @")
		return
	}
	ttl := agentTokenDefaultTTL
	if req.TTLSeconds != 0 {
		ttl = time.Duration(req.TTLSeconds) * time.Second
	}
	if ttl < time.Minute || ttl > agentTokenMaxTTL {
		httpError(w, http.StatusBadRequest, "ttl_seconds must be between 60 and 86400")
		return
	}
	secret := make([]byte, 32)
	run := make([]byte, 6)
	if _, err := rand.Read(secret); err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to create token")
		return
	}
	if _, err := rand.Read(run); err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to create token")
		return
	}
	token := agentTokenPrefix + base64.RawURLEncoding.EncodeToString(secret)
	t := store.AgentToken{
		ID: uuid.New(), ParentKeyID: *a.KeyID, Session: req.Tool + ":" + req.Launcher + "-" + hex.EncodeToString(run),
		Launcher: req.Launcher, Workspace: req.Workspace, Repo: req.Repo, ExpiresAt: time.Now().Add(ttl).UTC(),
	}
	if err := s.store.CreateAgentToken(r.Context(), t, auth.HashToken(token)); err != nil {
		slog.Error("create agent token", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to create token")
		return
	}
	s.audit(r, a, "agent_token.create", &t.Session)
	writeJSON(w, http.StatusCreated, map[string]any{"id": t.ID, "token": token, "session": t.Session, "expires_at": t.ExpiresAt})
}

// GET /agent-tokens lists the person's live agent tokens (never the tokens themselves).
func (s *Server) listAgentTokens(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.AgentToken != nil {
		httpError(w, http.StatusForbidden, "An agent token cannot list agent tokens")
		return
	}
	tokens, err := s.store.ListAgentTokens(r.Context(), a.ID)
	if err != nil {
		serverError(w, err, "Failed to list agent tokens")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tokens": tokens})
}

// DELETE /agent-tokens/{id} ends a token at once, on every instance.
func (s *Server) revokeAgentToken(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.AgentToken != nil {
		httpError(w, http.StatusForbidden, "An agent token cannot revoke agent tokens")
		return
	}
	id, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid token id")
		return
	}
	ok, err := s.store.RevokeAgentToken(r.Context(), a.ID, id)
	if err != nil {
		serverError(w, err, "Failed to revoke agent token")
		return
	}
	if !ok {
		httpError(w, http.StatusNotFound, "Agent token not found")
		return
	}
	s.auth.clear()
	idText := id.String()
	s.audit(r, a, "agent_token.revoke", &idText)
	w.WriteHeader(http.StatusNoContent)
}
