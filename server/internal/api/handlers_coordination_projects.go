// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"encoding/hex"
	"errors"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func projectRepoID(raw string) (string, bool) {
	id := store.NormalizeRepoID(strings.TrimSpace(raw))
	if len(id) != 64 {
		return "", false
	}
	if _, err := hex.DecodeString(id); err != nil {
		return "", false
	}
	return id, true
}

func (s *Server) coordinationProjectScope(w http.ResponseWriter, r *http.Request, a Agent, repoID string) (string, *store.CoordinationProject, bool) {
	scope := coordinationScope(a)
	if strings.TrimSpace(repoID) == "" || a.Team == nil || a.UserID == nil {
		return scope, nil, true
	}
	project, found, err := s.store.CoordinationProject(r.Context(), a.Team.ID, repoID)
	if err != nil {
		taskInternalError(w, "Failed to resolve coordination project", err)
		return "", nil, false
	}
	if !found {
		return scope, nil, true
	}
	allowed := a.teamCan(permPolicyManage)
	if !allowed {
		allowed, err = s.store.CoordinationProjectMember(r.Context(), project, *a.UserID)
		if err != nil {
			taskInternalError(w, "Failed to check coordination project access", err)
			return "", nil, false
		}
	}
	if !allowed || !a.teamCan(permCoordView) {
		httpError(w, http.StatusForbidden, "You do not have access to this coordination project")
		return "", nil, false
	}
	return store.CoordinationProjectScope(project.TenantID, project.RepoID), &project, true
}

func normalizeProjectResource(resource, repoID, repoName string, project *store.CoordinationProject) string {
	resource = store.NormalizeResourceForRepo(resource, repoID, repoName)
	if project == nil {
		return resource
	}
	return store.NormalizeProjectResource(resource, *project)
}

func (s *Server) coordinationProjectResource(w http.ResponseWriter, r *http.Request, a Agent, resource, repoID, repoName string) (string, *store.CoordinationProject, string, string, string, bool) {
	// Inbox messages remain private in the team scope unless the ADR 0053 opt-in
	// sharing flow is applied separately.
	if strings.HasPrefix(resource, "inbox/") {
		repoID = ""
	}
	scope, project, ok := s.coordinationProjectScope(w, r, a, repoID)
	if !ok {
		return "", nil, "", "", "", false
	}
	if project != nil {
		return scope, project, normalizeProjectResource(resource, repoID, repoName, project), project.RepoID, store.ProjectRepoName(project.CanonicalRepo), true
	}
	normalized, resolvedName, err := s.normalizeCoordinationResource(r.Context(), scope, resource, repoID, repoName)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to resolve repository identity")
		return "", nil, "", "", "", false
	}
	return scope, nil, normalized, repoID, resolvedName, true
}

func sanitizeProjectLeases(project *store.CoordinationProject, leases []store.Lease) []store.Lease {
	if project == nil || project.ShareIntents {
		return leases
	}
	for i := range leases {
		leases[i].Intent = ""
		leases[i].Status = lifecycleStatusJSON(leases[i].Status)
		leases[i].HandoffSummary = nil
		leases[i].HandoffTo = nil
	}
	return leases
}

func (s *Server) coordinationProject(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.Team == nil || a.UserID == nil || !a.teamCan(permPolicyManage) {
		httpError(w, http.StatusForbidden, "Only team owners and admins can manage coordination projects")
		return
	}
	id, ok := projectRepoID(r.PathValue("repo_id"))
	if !ok {
		httpError(w, http.StatusBadRequest, "repo_id must be a canonical 64-character repository identity")
		return
	}
	var req struct {
		CanonicalRepo string   `json:"canonical_repo"`
		Aliases       []string `json:"aliases"`
		Sharing       bool     `json:"sharing_enabled"`
		ShareIntents  bool     `json:"share_intents"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	if store.NormalizeRepoID(req.CanonicalRepo) != id {
		httpError(w, http.StatusBadRequest, "canonical_repo does not match repo_id")
		return
	}
	if len(req.Aliases) > 50 {
		httpError(w, http.StatusBadRequest, "at most 50 project aliases are allowed")
		return
	}
	aliases := make([]string, 0, len(req.Aliases))
	aliasNames := make([]string, 0, len(req.Aliases))
	seen := map[string]bool{id: true}
	for _, raw := range req.Aliases {
		alias, valid := projectRepoID(raw)
		if !valid {
			httpError(w, http.StatusBadRequest, "each alias must be a repository URL or 64-character identity")
			return
		}
		if !seen[alias] {
			aliases = append(aliases, alias)
			seen[alias] = true
		}
		if len(strings.TrimSpace(raw)) != 64 {
			name := store.ProjectRepoName(raw)
			if name != "" && name != "." && !strings.EqualFold(name, store.ProjectRepoName(req.CanonicalRepo)) {
				aliasNames = append(aliasNames, name)
			}
		}
	}
	p := store.CoordinationProject{TenantID: a.Team.ID, RepoID: id, CanonicalRepo: strings.TrimSpace(req.CanonicalRepo), Aliases: aliases, AliasNames: aliasNames, Sharing: req.Sharing, ShareIntents: req.ShareIntents, OwnerUserID: *a.UserID}
	if existing, found, err := s.store.CoordinationProject(r.Context(), a.Team.ID, id); err != nil {
		taskInternalError(w, "Failed to read coordination project", err)
		return
	} else if found {
		p.OwnerUserID = existing.OwnerUserID
	}
	if err := s.store.PutCoordinationProject(r.Context(), p); err != nil {
		if errors.Is(err, store.ErrProjectCoordinationConflict) {
			httpError(w, http.StatusConflict, err.Error())
			return
		}
		taskInternalError(w, "Failed to save coordination project", err)
		return
	}
	s.changed(store.CoordinationProjectScope(p.TenantID, p.RepoID))
	s.audit(r, a, "coordination.project.update", &p.CanonicalRepo)
	writeRedactedJSON(w, http.StatusOK, p)
}

func (s *Server) coordinationProjectMember(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.Team == nil || a.UserID == nil || !a.teamCan(permPolicyManage) {
		httpError(w, http.StatusForbidden, "Only team owners and admins can manage coordination project members")
		return
	}
	id, ok := projectRepoID(r.PathValue("repo_id"))
	if !ok {
		httpError(w, http.StatusBadRequest, "repo_id must be a canonical 64-character repository identity")
		return
	}
	project, found, err := s.store.CoordinationProject(r.Context(), a.Team.ID, id)
	if err != nil {
		taskInternalError(w, "Failed to read coordination project", err)
		return
	}
	if !found {
		httpError(w, http.StatusNotFound, "Coordination project not found")
		return
	}
	userID, err := uuid.Parse(r.PathValue("user_id"))
	if err != nil {
		httpError(w, http.StatusBadRequest, "Invalid user id")
		return
	}
	role, _, err := s.store.TeamAccess(r.Context(), project.TenantID, userID)
	if err != nil {
		taskInternalError(w, "Failed to verify project member", err)
		return
	}
	if role == "" {
		httpError(w, http.StatusBadRequest, "Project members must belong to the team")
		return
	}
	allow := r.Method == http.MethodPut
	if err := s.store.SetCoordinationProjectMember(r.Context(), project, userID, *a.UserID, allow); err != nil {
		taskInternalError(w, "Failed to update coordination project member", err)
		return
	}
	s.changed(store.CoordinationProjectScope(project.TenantID, project.RepoID))
	s.audit(r, a, "coordination.project.member", &project.CanonicalRepo)
	writeRedactedJSON(w, http.StatusOK, map[string]any{"repo_id": project.RepoID, "user_id": userID, "allowed": allow})
}
