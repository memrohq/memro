// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"errors"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/store"
)

func teamKnowledgeProjectAllowed(scope domain.TeamScope, projectID string, topics []string) bool {
	switch scope.Mode {
	case "all":
		return true
	case "topics":
		for _, topic := range topics {
			if slices.Contains(scope.Topics, topic) {
				return true
			}
		}
		return false
	default:
		return scope.AllProjects || slices.Contains(scope.Projects, projectID)
	}
}

// POST /teams/{team_id}/memories/{id}/promote is the explicit opt-in for promoting a personal
// memory to a team project. Ordinary personal saves never enter team scope.
func (s *Server) shareMemoryToTeam(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.UserID == nil {
		httpError(w, http.StatusForbidden, "A person session is required to share a personal memory")
		return
	}
	id, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid memory ID format")
		return
	}
	var req struct {
		ProjectID *string `json:"project_id"`
		Reason    string  `json:"reason"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	teamID, err := uuid.Parse(strings.TrimSpace(r.PathValue("team_id")))
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid team ID format")
		return
	}
	projectID, err := projectParam(req.ProjectID)
	if err != nil || projectID == "" {
		httpError(w, http.StatusBadRequest, "project_id is required and must be at most 200 printable characters")
		return
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" || utf8.RuneCountInString(reason) > 500 {
		httpError(w, http.StatusBadRequest, "reason is required and must be at most 500 characters")
		return
	}
	old, err := s.store.GetMemory(r.Context(), id, a.ID, a.TenantID)
	if err != nil {
		taskInternalError(w, "Failed to load memory", err)
		return
	}
	if old == nil {
		httpError(w, http.StatusNotFound, "Memory not found")
		return
	}
	if old.TeamID != nil {
		httpError(w, http.StatusConflict, "Memory is already in a team scope")
		return
	}
	if old.MemoryType == domain.Profile {
		httpError(w, http.StatusForbidden, "Profile memories cannot be shared with a team")
		return
	}
	// Skills are instructions teammates' agents will follow, so an agent's key
	// may not share one, only its person signed in (#371).
	if old.IsSkill() && !s.humanSession(w, a) {
		return
	}
	role, scope, err := s.store.TeamAccess(r.Context(), teamID, *a.UserID)
	if err != nil {
		taskInternalError(w, "Failed to check team membership", err)
		return
	}
	teamAgent := a
	teamAgent.Team, teamAgent.TeamRole = &scope, role
	if !teamAgent.teamCan(permMemoryWrite) {
		httpError(w, http.StatusForbidden, "Team membership with memory.write permission is required")
		return
	}
	if !teamKnowledgeProjectAllowed(scope, projectID, old.Topics) {
		httpError(w, http.StatusForbidden, "The team's sharing policy does not include this project or topic")
		return
	}
	shared, err := s.store.PromotePersonalMemoryToTeam(r.Context(), id, a.ID, a.TenantID, teamID, projectID, reason)
	if err != nil {
		taskInternalError(w, "Failed to promote memory to team scope", err)
		return
	}
	if shared == nil {
		httpError(w, http.StatusConflict, "Memory changed before it could be shared")
		return
	}
	resourceID := id.String()
	auditActor := a
	auditActor.TenantID = teamID
	s.auditChange(r, auditActor, "team_memory.promote", &resourceID,
		map[string]any{"team_id": nil, "project_id": old.ProjectID},
		map[string]any{"team_id": teamID, "project_id": projectID}, reason)
	s.engine.Cache().InvalidateAgent(a.ID)
	writeJSON(w, http.StatusOK, map[string]any{"memory": shared, "shared": true})
}

// Bulk disclosure needs a signed-in person. An agent key cannot give consent.
func (s *Server) bulkShareMemories(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.UserID == nil || a.Via != "session" {
		httpError(w, 403, "Sign in as yourself to share memories")
		return
	}
	team, err := uuid.Parse(r.PathValue("team_id"))
	if err != nil {
		httpError(w, 400, "Invalid team ID")
		return
	}
	var req store.ShareRequest
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, 400, "Invalid request")
		return
	}
	req.Project = strings.TrimSpace(req.Project)
	req.Topic = strings.TrimSpace(req.Topic)
	count := 0
	for _, used := range []bool{req.Project != "", req.Topic != "", req.All, req.Undo != uuid.Nil} {
		if used {
			count++
		}
	}
	if count != 1 || (req.Undo != uuid.Nil && req.Confirm != "") || utf8.RuneCountInString(req.Project) > 200 || utf8.RuneCountInString(req.Topic) > 200 {
		httpError(w, 400, "Choose one project, topic, all eligible memories or an undo batch")
		return
	}
	actor := a
	actor.TenantID = team
	action, reason := "team_memory.promote", "Confirmed team sharing preview"
	if req.Undo != uuid.Nil {
		action, reason = "team_memory.unshare", "Undid team sharing batch"
	}
	audit := s.auditRecord(r, actor, action, nil, nil, nil, reason)
	result, err := s.store.SharePersonalMemories(r.Context(), a.ID, a.TenantID, *a.UserID, team, req, audit, func(role string) bool {
		return (Agent{Team: &domain.TeamScope{ID: team}, TeamRole: role}).teamCan(permMemoryWrite)
	})
	switch {
	case errors.Is(err, store.ErrShareDenied):
		httpError(w, 403, "Team memory write permission required")
	case errors.Is(err, store.ErrShareChanged):
		httpError(w, 409, "The selection changed. Preview it again before sharing.")
	case err != nil:
		taskInternalError(w, "Could not share memories", err)
	default:
		if req.Confirm != "" || req.Undo != uuid.Nil {
			s.engine.Cache().InvalidateAgent(a.ID)
		}
		writeJSON(w, 200, result)
	}
}
