// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

func observationWindow(w http.ResponseWriter, r *http.Request) (store.ObservationWindow, bool) {
	w.Header().Set("Cache-Control", "private, no-store")
	days := 7
	switch r.URL.Query().Get("days") {
	case "", "7":
	case "30":
		days = 30
	default:
		httpError(w, 400, "days must be 7 or 30")
		return store.ObservationWindow{}, false
	}
	now := time.Now().UTC()
	return store.ObservationWindow{Start: now.AddDate(0, 0, 1-days).Format(time.DateOnly), End: now.Format(time.DateOnly)}, true
}

func (s *Server) agentObservability(w http.ResponseWriter, r *http.Request) {
	window, ok := observationWindow(w, r)
	if !ok {
		return
	}
	a := agentFrom(r)
	// Never accept an identity from a URL parameter or request body.
	report, err := s.store.AgentObservability(r.Context(), a.TenantID, a.ID, window)
	if err != nil {
		serverError(w, err, "Failed to read agent metrics")
		return
	}
	writeJSON(w, http.StatusOK, report)
}

func (s *Server) adminActivation(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r, agentFrom(r)) {
		return
	}
	window, ok := observationWindow(w, r)
	if !ok {
		return
	}
	report, err := s.store.Activation(r.Context(), window)
	if err != nil {
		serverError(w, err, "Failed to read activation counts")
		return
	}
	writeJSON(w, http.StatusOK, report)
}
