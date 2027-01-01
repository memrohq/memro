// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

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
	// The same rule as the task board: a team role must be allowed to view coordination.
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok || !s.taskReadAllowed(w, a) {
		return
	}
	entries, machines, err := s.store.CoordinationTimeline(r.Context(), coordinationScope(a), session, limit)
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

// GET /coordination/summary?since=12h: what agents did in the period (#294).
// since takes Go durations or days ("7d"), from one minute up to 31 days.
func (s *Server) coordinationSummary(w http.ResponseWriter, r *http.Request) {
	period, err := parseSummaryPeriod(r.URL.Query().Get("since"))
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	// Resolve a person's selected team the way tasks and spend do.
	agent, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok || !s.taskReadAllowed(w, agent) {
		return
	}
	scope, project, ok := s.coordinationProjectScope(w, r, agent, r.URL.Query().Get("repo_id"))
	if !ok {
		return
	}
	summary, err := s.store.CoordinationSummary(r.Context(), scope, time.Now().UTC().Add(-period))
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to build coordination summary")
		return
	}
	if project != nil && !project.ShareIntents {
		for _, list := range [][]store.SummaryAgent{summary.Agents, summary.Waiting} {
			for i := range list {
				list[i].Task, list[i].Summary = "", ""
			}
		}
	}
	writeRedactedJSON(w, http.StatusOK, summary)
}

func parseSummaryPeriod(raw string) (time.Duration, error) {
	if raw == "" {
		return 24 * time.Hour, nil
	}
	d, err := time.ParseDuration(raw)
	if days, ok := strings.CutSuffix(raw, "d"); ok {
		var n int
		n, err = strconv.Atoi(days)
		d = time.Duration(n) * 24 * time.Hour
	}
	if err != nil || d < time.Minute || d > 31*24*time.Hour {
		return 0, errors.New(`since must be a period such as "12h" or "7d", from 1m to 31d`)
	}
	return d, nil
}

// GET /coordination/health uses the same personal or team scope as timelines.
func (s *Server) coordinationHealth(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok || !s.taskReadAllowed(w, a) {
		return
	}
	days := 7
	switch r.URL.Query().Get("days") {
	case "", "7":
	case "30":
		days = 30
	default:
		httpError(w, 400, "days must be 7 or 30")
		return
	}
	now := time.Now().UTC()
	since := now.Truncate(24*time.Hour).AddDate(0, 0, 1-days)
	if r.URL.Query().Get("view") == "work" {
		if a.Team == nil {
			httpError(w, 400, "Select a team to view throughput")
			return
		}
		rows, err := s.store.TeamWork(r.Context(), coordinationScope(a), since.AddDate(0, 0, -days), now)
		if err != nil {
			serverError(w, err, "Failed to read team throughput")
			return
		}
		writeRedactedJSON(w, http.StatusOK, map[string]any{"start": since.Format("2006-01-02"), "rows": rows})
		return
	}
	report, err := s.store.CoordinationHealth(r.Context(), coordinationScope(a), since)
	if err != nil {
		serverError(w, err, "Failed to read coordination health")
		return
	}
	writeRedactedJSON(w, http.StatusOK, report)
}
