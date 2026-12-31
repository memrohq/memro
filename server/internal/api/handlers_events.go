// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

// eventOutcomes are the moments the hooks report (see cli/src/hook.js log()).
var eventOutcomes = map[string]bool{
	"cross-checkout-open": true, "unclaimed-write": true,
	"deny": true, "waiting": true, "waited": true, "warn": true, "shared-edit": true, "git-deny": true, "busy": true, "rule-warn": true, "rule-shown": true,
	"conflict-pair-notified": true, "push-overlap-warned": true, "wip-commit-refused": true, "overlap-resolved": true,
}

var timingTool = regexp.MustCompile("^(darwin|win32|linux)/(SessionStart|SessionEnd|UserPromptSubmit|PreToolUse|PostToolUse|Stop)$")
var timingValue = regexp.MustCompile("^[0-9]{1,6} ms$")

const maxEventsPerPost = 50

func knownCoordinationEvents(events []store.CoordinationEvent) ([]store.CoordinationEvent, int) {
	known := make([]store.CoordinationEvent, 0, len(events))
	skipped := 0
	for _, event := range events {
		if event.Outcome == "hook-timing" && timingTool.MatchString(event.Tool) && timingValue.MatchString(event.Detail) {
			known = append(known, store.CoordinationEvent{Session: event.Session, RepoID: event.RepoID, Tool: event.Tool, Outcome: event.Outcome, Detail: event.Detail})
			continue
		}
		if !eventOutcomes[event.Outcome] {
			skipped++
			continue
		}
		known = append(known, event)
	}
	return known, skipped
}

// POST /coordination/events: hooks report refusals, waits and warnings, so
// every machine's conflicts show in the apps, not only the one they happened on.
func (s *Server) coordinationEventsPost(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RepoID string                    `json:"repo_id"`
		Events []store.CoordinationEvent `json:"events"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	if len(req.Events) == 0 || len(req.Events) > maxEventsPerPost {
		httpError(w, http.StatusBadRequest, "events must hold 1 to 50 events")
		return
	}
	agent := agentFrom(r)
	if !s.coordWriteAllowed(w, agent) {
		return
	}
	known, skipped := knownCoordinationEvents(req.Events)
	req.Events = known
	for i := range req.Events {
		e := &req.Events[i]
		e.Session = coordinationSession(r, agent, e.Session)
		if e.TaskID != nil && !strings.HasPrefix(*e.TaskID, "tsk_") {
			httpError(w, http.StatusBadRequest, "invalid task_id")
			return
		}
		if (e.TaskID == nil) != (e.AttemptID == nil) {
			httpError(w, http.StatusBadRequest, "task_id and attempt_id must be sent together")
			return
		}
		if e.AttemptID != nil && !strings.HasPrefix(*e.AttemptID, "att_") {
			httpError(w, http.StatusBadRequest, "invalid attempt_id")
			return
		}
		for _, f := range []*string{&e.Session, &e.Tool, &e.Resource, &e.Holder, &e.Detail} {
			if len(*f) > 500 {
				*f = (*f)[:500]
			}
			*f = safeTaskText(*f)
		}
	}
	eventsByScope := map[string][]store.CoordinationEvent{}
	for i := range req.Events {
		e := &req.Events[i]
		if e.RepoID == "" {
			e.RepoID = req.RepoID
		}
		scope, project, ok := s.coordinationProjectScope(w, r, agent, e.RepoID)
		if !ok {
			return
		}
		if project != nil {
			e.Resource = normalizeProjectResource(e.Resource, e.RepoID, "", project)
			e.RepoID = project.RepoID
		}
		eventsByScope[scope] = append(eventsByScope[scope], *e)
	}
	for scopeKey, events := range eventsByScope {
		if len(events) > 0 {
			if err := s.store.AddCoordinationEvents(r.Context(), scopeKey, agent.ID, events); err != nil {
				httpError(w, http.StatusInternalServerError, "Failed to record events")
				return
			}
			s.changed(scopeKey)
		}
	}
	writeRedactedJSON(w, http.StatusOK, map[string]int{"skipped_events": skipped})
}

// GET /coordination/events?since=<RFC 3339>&limit=: newest first; the last 24 h by default.
func (s *Server) coordinationEventsList(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	since := time.Now().Add(-24 * time.Hour)
	if v := r.URL.Query().Get("since"); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			httpError(w, http.StatusBadRequest, "since must be an RFC 3339 time")
			return
		}
		since = t
	}
	limit := 500
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			httpError(w, http.StatusBadRequest, "limit must be a positive number")
			return
		}
		limit = min(n, 2000)
	}
	scopeKey, project, ok := s.coordinationProjectScope(w, r, a, r.URL.Query().Get("repo_id"))
	if !ok {
		return
	}
	events, err := s.store.CoordinationEvents(r.Context(), scopeKey, since, limit)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to list events")
		return
	}
	if project != nil && !project.ShareIntents {
		for i := range events {
			events[i].Detail = ""
		}
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"events": events})
}
