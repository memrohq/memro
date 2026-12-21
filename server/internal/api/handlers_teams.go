package api

import (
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
	s.auth.clear() // keys cache the policy with their owner; apply it now on this instance
	id := tid.String()
	s.audit(r, agentFrom(r), "team.sharing", &id)
	writeJSON(w, http.StatusOK, sharingJSON(scope))
}

func sharingJSON(sc domain.TeamScope) map[string]any {
	return map[string]any{"mode": sc.Mode, "all_projects": sc.AllProjects, "projects": sc.Projects, "topics": sc.Topics}
}
