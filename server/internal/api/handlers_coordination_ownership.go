// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"path"
	"strings"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func (s *Server) coordinationOwnershipProject(w http.ResponseWriter, r *http.Request) (Agent, store.CoordinationProject, bool) {
	a := agentFrom(r)
	repoID, ok := projectRepoID(r.PathValue("repo_id"))
	if !ok {
		httpError(w, http.StatusBadRequest, "repo_id must be a canonical 64-character repository identity")
		return a, store.CoordinationProject{}, false
	}
	_, project, ok := s.coordinationProjectScope(w, r, a, repoID)
	if !ok {
		return a, store.CoordinationProject{}, false
	}
	if project == nil {
		httpError(w, http.StatusNotFound, "Coordination project not found")
		return a, store.CoordinationProject{}, false
	}
	return a, *project, true
}

func coordinationOwnershipPath(resource string, project store.CoordinationProject) (string, bool) {
	resource = normalizeProjectResource(resource, project.RepoID, store.ProjectRepoName(project.CanonicalRepo), &project)
	name := store.ProjectRepoName(project.CanonicalRepo)
	prefix := name + "/"
	if name == "" || !strings.HasPrefix(resource, prefix) {
		return "", false
	}
	pathPrefix := strings.TrimPrefix(resource, prefix)
	if pathPrefix == "" || pathPrefix == "." || strings.HasPrefix(pathPrefix, "../") || pathPrefix == ".." || strings.HasPrefix(pathPrefix, "/") {
		return "", false
	}
	pathPrefix = path.Clean(pathPrefix)
	if pathPrefix == "." || pathPrefix == ".." || strings.HasPrefix(pathPrefix, "../") {
		return "", false
	}
	return pathPrefix, true
}

func (s *Server) coordinationOwnership(w http.ResponseWriter, r *http.Request) {
	a, project, ok := s.coordinationOwnershipProject(w, r)
	if !ok {
		return
	}
	switch r.Method {
	case http.MethodGet:
		if resource := r.URL.Query().Get("resource"); resource != "" {
			pathPrefix, valid := coordinationOwnershipPath(resource, project)
			if !valid {
				httpError(w, http.StatusBadRequest, "resource must be a canonical repo-relative file or directory path")
				return
			}
			owner, err := s.store.CoordinationPathOwner(r.Context(), project.TenantID, project.RepoID, pathPrefix)
			if err != nil {
				taskInternalError(w, "Failed to resolve path owner", err)
				return
			}
			writeRedactedJSON(w, http.StatusOK, map[string]any{"resource": resource, "owner": owner})
			return
		}
		owners, err := s.store.CoordinationPathOwners(r.Context(), project.TenantID, project.RepoID)
		if err != nil {
			taskInternalError(w, "Failed to list path owners", err)
			return
		}
		writeRedactedJSON(w, http.StatusOK, map[string]any{"owners": owners})
	case http.MethodPut, http.MethodDelete:
		if a.UserID == nil || !a.teamCan(permPolicyManage) {
			httpError(w, http.StatusForbidden, "Only team owners and admins can manage path owners")
			return
		}
		var req struct {
			Resource    string `json:"resource"`
			OwnerUserID string `json:"owner_user_id"`
		}
		if err := decodeJSON(body(r), &req); err != nil {
			httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
			return
		}
		pathPrefix, valid := coordinationOwnershipPath(req.Resource, project)
		if !valid {
			httpError(w, http.StatusBadRequest, "resource must be a canonical repo-relative file or directory path")
			return
		}
		if r.Method == http.MethodDelete {
			if err := s.store.DeleteCoordinationPathOwner(r.Context(), project.TenantID, project.RepoID, pathPrefix); err != nil {
				taskInternalError(w, "Failed to remove path owner", err)
				return
			}
		} else {
			ownerID, err := uuid.Parse(req.OwnerUserID)
			if err != nil {
				httpError(w, http.StatusBadRequest, "owner_user_id must be a team member id")
				return
			}
			role, _, err := s.store.TeamAccess(r.Context(), project.TenantID, ownerID)
			if err != nil {
				taskInternalError(w, "Failed to verify path owner", err)
				return
			}
			if role == "" {
				httpError(w, http.StatusBadRequest, "Path owners must belong to the team")
				return
			}
			member, err := s.store.CoordinationProjectMember(r.Context(), project, ownerID)
			if err != nil {
				taskInternalError(w, "Failed to verify project owner access", err)
				return
			}
			if !member {
				httpError(w, http.StatusBadRequest, "Path owners must have access to the project")
				return
			}
			if err := s.store.PutCoordinationPathOwner(r.Context(), project.TenantID, project.RepoID, pathPrefix, ownerID, *a.UserID); err != nil {
				taskInternalError(w, "Failed to set path owner", err)
				return
			}
		}
		scope := store.CoordinationProjectScope(project.TenantID, project.RepoID)
		s.changed(scope)
		s.audit(r, a, "coordination.ownership.update", &req.Resource)
		writeRedactedJSON(w, http.StatusOK, map[string]any{"resource": req.Resource, "owner_user_id": req.OwnerUserID, "removed": r.Method == http.MethodDelete})
	default:
		httpError(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}
