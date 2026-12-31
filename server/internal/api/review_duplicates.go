// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"github.com/google/uuid"
	"net/http"
)

func (s *Server) reviewDuplicates(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	newest, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		httpError(w, 400, "Invalid newer memory ID")
		return
	}
	if r.Method == http.MethodGet {
		pairs, err := s.store.ReviewDuplicates(r.Context(), newest, a.ID, a.TenantID, s.embed.Model())
		if err != nil {
			httpError(w, 500, "Could not preview duplicates")
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 200, map[string]any{"pairs": pairs})
		return
	}
	var req struct {
		Older   uuid.UUID `json:"older_id"`
		Confirm bool      `json:"confirm"`
	}
	if decodeJSON(body(r), &req) != nil || !req.Confirm || req.Older == uuid.Nil || req.Older == newest {
		httpError(w, 400, "Confirm an older memory ID to merge")
		return
	}
	changed, err := s.store.MergeDuplicate(r.Context(), newest, req.Older, a.ID, a.TenantID, s.embed.Model())
	if err != nil {
		httpError(w, 500, "Could not confirm duplicate merge")
		return
	}
	if !changed {
		httpError(w, 409, "No matching current pair. Preview again.")
		return
	}
	s.engine.Cache().InvalidateAgent(a.ID)
	old := req.Older.String()
	s.auditChange(r, a, "memory.merge", &old, nil, map[string]any{"merged_into": newest.String()}, "Confirmed duplicate")
	writeJSON(w, 200, map[string]any{"older_id": old, "newer_id": newest})
}
