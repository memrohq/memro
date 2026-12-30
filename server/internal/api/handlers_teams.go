// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"errors"
	"regexp"

	"github.com/google/uuid"
	"log/slog"
	"net/http"
	"slices"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/store"
)

// GET /tenant/{id}/sharing: what the team shares (ADR 0045 §3). Any member may read it.
func (s *Server) getTeamSharing(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	tid, _, ok := s.tenantAccess(w, r, store.Roles...)
	if !ok {
		return
	}
	_, scope, err := s.store.TeamAccess(r.Context(), tid, *a.UserID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Database error")
		return
	}
	writeJSON(w, http.StatusOK, sharingJSON(scope))
}

// PUT /tenant/{id}/sharing {"mode": "projects"|"topics"|"all", "all_projects", "projects", "topics"}.
// Owners and admins only (policy.manage).
func (s *Server) setTeamSharing(w http.ResponseWriter, r *http.Request) {
	tid, _, ok := s.tenantAccess(w, r, store.RoleOwner, store.RoleAdmin)
	if !ok {
		return
	}
	var req struct {
		Mode        string   `json:"mode"`
		AllProjects bool     `json:"all_projects"`
		Projects    []string `json:"projects"`
		Topics      []string `json:"topics"`
	}
	if err := decodeJSON(body(r), &req); err != nil || !slices.Contains([]string{"projects", "topics", "all"}, req.Mode) {
		httpError(w, http.StatusBadRequest, `mode must be "projects", "topics" or "all"`)
		return
	}
	if len(req.Projects) > 500 || len(req.Topics) > 100 {
		httpError(w, http.StatusBadRequest, "at most 500 projects and 100 topics")
		return
	}
	scope := domain.TeamScope{ID: tid, Mode: req.Mode, AllProjects: req.AllProjects, Projects: req.Projects, Topics: req.Topics}
	if err := s.store.SetTeamSharing(r.Context(), tid, scope); err != nil {
		slog.Error("set team sharing", "err", err)
		httpError(w, http.StatusInternalServerError, "Database error")
		return
	}
	s.auth.clear() // keys cache the policy with their owner; apply it now, on every instance
	id := tid.String()
	s.audit(r, agentFrom(r), "team.sharing", &id)
	writeJSON(w, http.StatusOK, sharingJSON(scope))
}

func sharingJSON(sc domain.TeamScope) map[string]any {
	return map[string]any{"mode": sc.Mode, "all_projects": sc.AllProjects, "projects": sc.Projects, "topics": sc.Topics}
}

// memoryOwner is who a memory change acts as: the caller, or, for an owner or
// admin (memory.edit_any), the teammate whose agent saved a shared memory.
func (s *Server) memoryOwner(r *http.Request, a Agent, id uuid.UUID) Agent {
	if !a.teamCan(permMemoryEditAny) {
		return a
	}
	agentID, tenantID, ok, err := s.store.TeamMemoryOwner(r.Context(), id, a.Team.ID)
	if err != nil || !ok || agentID == a.ID {
		return a
	}
	mid := id.String()
	s.audit(r, a, "team_memory.change", &mid) // names the person who changed it
	o := a
	o.ID, o.TenantID = agentID, tenantID
	return o
}

var topicPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

// memoryTopics checks the topics a memory is saved with: up to 10 short
// lower-case words, as a team's sharing policy lists them.
func memoryTopics(topics []string) ([]string, error) {
	if len(topics) > 10 {
		return nil, errors.New("at most 10 topics")
	}
	for _, t := range topics {
		if !topicPattern.MatchString(t) {
			return nil, errors.New("topics are lower-case words or hyphenated words, up to 40 characters")
		}
	}
	return topics, nil
}
