// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

const maxCodeownersBytes = 1024 * 1024

func codeownersPreviewHash(preview codeownersImportPreview) string {
	raw, _ := json.Marshal(preview)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (s *Server) coordinationOwnershipCodeownersImport(w http.ResponseWriter, r *http.Request) {
	a, project, ok := s.coordinationOwnershipProject(w, r)
	if !ok {
		return
	}
	if a.UserID == nil || !a.teamCan(permPolicyManage) {
		httpError(w, http.StatusForbidden, "Only team owners and admins can import CODEOWNERS")
		return
	}
	if r.Method != http.MethodPost {
		httpError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req codeownersImportRequest
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	if len(req.Content) > maxCodeownersBytes {
		httpError(w, http.StatusRequestEntityTooLarge, "CODEOWNERS content exceeds 1 MiB")
		return
	}
	if req.Source != "CODEOWNERS" && req.Source != ".github/CODEOWNERS" && req.Source != "docs/CODEOWNERS" {
		httpError(w, http.StatusBadRequest, "source must be CODEOWNERS, .github/CODEOWNERS, or docs/CODEOWNERS")
		return
	}
	if strings.TrimSpace(req.Content) == "" {
		httpError(w, http.StatusBadRequest, "content is required")
		return
	}
	ownerMap, err := s.store.CoordinationCodeownerOwnerMap(r.Context(), project)
	if err != nil {
		taskInternalError(w, "Failed to map CODEOWNERS members", err)
		return
	}
	preview := previewCodeowners(req.Content, req.Source, project, ownerMap)
	previewHash := codeownersPreviewHash(preview)
	if r.PathValue("action") == "apply" {
		if req.PreviewHash != previewHash {
			httpError(w, http.StatusConflict, "preview_hash does not match the current CODEOWNERS mapping; preview again")
			return
		}
		owners := make(map[string]uuid.UUID, len(preview.Mapped))
		for _, rule := range preview.Mapped {
			owners[rule.PathPrefix] = rule.OwnerUserID
		}
		if err := s.store.ImportCoordinationPathOwners(r.Context(), project.TenantID, project.RepoID, owners, *a.UserID); err != nil {
			taskInternalError(w, "Failed to apply CODEOWNERS ownership", err)
			return
		}
		source := req.Source
		s.auditChange(r, a, "coordination.ownership.import", &source, nil, map[string]any{"mapped": len(preview.Mapped), "unmapped": len(preview.Unmapped), "unsupported": len(preview.Unsupported)}, "CODEOWNERS import")
		s.changed(store.CoordinationProjectScope(project.TenantID, project.RepoID))
		writeRedactedJSON(w, http.StatusOK, map[string]any{"applied": true, "preview_hash": previewHash, "preview": preview})
		return
	}
	if r.PathValue("action") != "preview" {
		httpError(w, http.StatusNotFound, "not found")
		return
	}
	preview.PreviewHash = previewHash
	writeRedactedJSON(w, http.StatusOK, preview)
}
