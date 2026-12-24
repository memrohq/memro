// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func (s *Server) coordinationPersonHandoff(w http.ResponseWriter, r *http.Request) {
	a, project, ok := s.coordinationOwnershipProject(w, r)
	if !ok {
		return
	}
	if a.UserID == nil {
		httpError(w, http.StatusForbidden, "A person session is required")
		return
	}
	if r.Method == http.MethodGet {
		notices, err := s.store.CoordinationPersonHandoffNotifications(r.Context(), project, *a.UserID)
		if err != nil {
			taskInternalError(w, "Failed to list handoff notifications", err)
			return
		}
		writeRedactedJSON(w, http.StatusOK, map[string]any{"notifications": notices})
		return
	}
	if r.Method != http.MethodPost {
		httpError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if !a.teamCan(permCoordTask) || !a.teamCan(permCoordClaim) {
		httpError(w, http.StatusForbidden, "Your role cannot hand off coordination work")
		return
	}
	var req struct {
		FromUserID string `json:"from_user_id"`
		ToUserID   string `json:"to_user_id"`
		Summary    string `json:"summary"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	from := *a.UserID
	if strings.TrimSpace(req.FromUserID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(req.FromUserID))
		if err != nil {
			httpError(w, http.StatusBadRequest, "from_user_id must be a user UUID")
			return
		}
		if parsed != from && !a.teamCan(permPolicyManage) {
			httpError(w, http.StatusForbidden, "Only a team owner or admin can hand off another person’s work")
			return
		}
		from = parsed
	}
	summary := strings.TrimSpace(req.Summary)
	if summary == "" || len(summary) > 4000 {
		httpError(w, http.StatusBadRequest, "summary is required and must be at most 4000 characters")
		return
	}
	var to uuid.UUID
	if strings.TrimSpace(req.ToUserID) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(req.ToUserID))
		if err != nil {
			httpError(w, http.StatusBadRequest, "to_user_id must be a user UUID")
			return
		}
		to = parsed
	} else {
		suggested, err := s.store.SuggestedCoordinationHandoffReceiver(r.Context(), project, from)
		if err != nil {
			taskInternalError(w, "Failed to suggest a handoff receiver", err)
			return
		}
		if suggested == nil {
			httpError(w, http.StatusBadRequest, "to_user_id is required because no available path owner can be suggested")
			return
		}
		to = *suggested
	}
	if to == from {
		httpError(w, http.StatusBadRequest, "receiver must be a different project member")
		return
	}
	role, _, err := s.store.TeamAccess(r.Context(), project.TenantID, to)
	if err != nil {
		taskInternalError(w, "Failed to verify handoff receiver", err)
		return
	}
	if role == "" {
		httpError(w, http.StatusBadRequest, "receiver must belong to the project team")
		return
	}
	member, err := s.store.CoordinationProjectMember(r.Context(), project, to)
	if err != nil {
		taskInternalError(w, "Failed to verify project receiver", err)
		return
	}
	if !member {
		httpError(w, http.StatusBadRequest, "receiver must have project access")
		return
	}
	actor := taskActor(a, taskSession(r, a))
	notice, err := s.store.HandoffCoordinationPerson(r.Context(), project, from, to, safeTaskText(summary), actor)
	if err != nil {
		taskInternalError(w, "Failed to hand off coordination work", err)
		return
	}
	scope := store.CoordinationProjectScope(project.TenantID, project.RepoID)
	s.changed(scope)
	if notice.TaskCount > 0 {
		s.changed("team:" + project.TenantID.String())
	}
	resource := project.CanonicalRepo
	s.auditChange(r, a, "coordination.person_handoff", &resource, map[string]any{"from_user_id": from}, map[string]any{"to_user_id": to, "task_count": notice.TaskCount, "hold_count": notice.HoldCount}, summary)
	writeRedactedJSON(w, http.StatusOK, map[string]any{"handoff": notice, "suggested_receiver_id": to})
}
