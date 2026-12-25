// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"strconv"

	"github.com/memrohq/memro/server/internal/store"
)

// GET /coordination/timeline?session=<id>&limit=<n> returns one session's
// coordination history and the scope's machine freshness summary.
func (s *Server) coordinationTimeline(w http.ResponseWriter, r *http.Request) {
	session := r.URL.Query().Get("session")
	if session == "" || len(session) > 200 {
		httpError(w, http.StatusBadRequest, "session is required (at most 200 characters)")
		return
	}
	limit := 200
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 {
			httpError(w, http.StatusBadRequest, "limit must be a positive number")
			return
		}
		limit = min(n, 500)
	}
	entries, machines, err := s.store.CoordinationTimeline(r.Context(), coordinationScope(agentFrom(r)), session, limit)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read coordination timeline")
		return
	}
	if entries == nil {
		entries = []store.TimelineEntry{}
	}
	if machines == nil {
		machines = []store.MachineFreshness{}
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"session": session, "timeline": entries, "machines": machines})
}
