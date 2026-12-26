// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const machineStreamPoll = time.Second

// GET /coordination/machines/stream?machine_id=<id> delivers durable scope
// invalidations to a synced machine. The event carries no board content; the
// machine refetches data with its normal scoped credentials.
// maxStreamLifetime bounds how long one authorisation lasts on an open stream.
const maxStreamLifetime = 15 * time.Minute

func (s *Server) coordinationMachineStream(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.Via != "api_key" {
		httpError(w, http.StatusForbidden, "machine streams require an API key")
		return
	}
	machine := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("machine_id")))
	if machine == "" || len(machine) > 100 {
		httpError(w, http.StatusBadRequest, "machine_id is required")
		return
	}
	repoID := r.URL.Query().Get("repo_id")
	scope, _, ok := s.coordinationProjectScope(w, r, a, repoID)
	if !ok {
		return
	}
	found, err := s.store.MachineSyncedRecently(r.Context(), scope, machine)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to verify machine")
		return
	}
	if !found {
		httpError(w, http.StatusForbidden, "machine is not registered in this coordination scope")
		return
	}
	resume := r.Header.Get("Last-Event-ID")
	if resume == "" {
		resume = r.URL.Query().Get("after")
	}
	var cursor int64
	if resume != "" {
		cursor, err = strconv.ParseInt(resume, 10, 64)
		if err != nil || cursor < 0 {
			httpError(w, http.StatusBadRequest, "Last-Event-ID must be a non-negative cursor")
			return
		}
	}
	ch, done := s.stream.subscribe(scope)
	defer done()
	if resume == "" {
		cursor, err = s.store.LatestCoordinationPushID(r.Context(), scope)
		if err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to read stream cursor")
			return
		}
	}
	// The lifetime holds even if a slow reader blocks a write or a query is in progress.
	end := time.Now().Add(maxStreamLifetime)
	ctx, cancel := context.WithDeadline(r.Context(), end)
	defer cancel()
	r = r.WithContext(ctx)
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(end)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	if _, err := fmt.Fprintf(w, "id: %d\nevent: ready\ndata: {}\n\n", cursor); err != nil || rc.Flush() != nil {
		return
	}
	ping := time.NewTicker(streamPing)
	defer ping.Stop()
	poll := time.NewTicker(machineStreamPoll)
	defer poll.Stop()
	// Authorisation was checked when the stream opened: end it now and then, so the
	// client reconnects (from its Last-Event-ID) with a revoked key or role refused.
	lifetime := time.NewTimer(maxStreamLifetime)
	defer lifetime.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-lifetime.C:
			return
		case <-ch:
		case <-poll.C:
		case <-ping.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil || rc.Flush() != nil {
				return
			}
		}
		if _, _, ok := s.coordinationProjectScope(w, r, a, repoID); !ok {
			return
		}
		events, err := s.store.CoordinationPushEvents(r.Context(), scope, cursor, 200)
		if err != nil {
			return
		}
		for _, event := range events {
			if _, err := fmt.Fprintf(w, "id: %d\nevent: coordination\ndata: {\"kind\":\"change\",\"created_at\":%q}\n\n", event.ID, event.CreatedAt.UTC().Format(time.RFC3339Nano)); err != nil {
				return
			}
			cursor = event.ID
		}
		if len(events) > 0 && rc.Flush() != nil {
			return
		}
	}
}
