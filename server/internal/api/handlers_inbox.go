// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"regexp"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

// GET /coordination/inbox — everything waiting on the person across machines
// and tools (#293): approvals, questions, predicted conflicts, failing tests.
// Approvals carry what /coordination/commands needs to answer them (#268).
func (s *Server) coordinationInbox(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.coordinationReader(w, r)
	if !ok {
		return
	}
	scopeKey, project, ok := s.coordinationProjectScope(w, r, agent, r.URL.Query().Get("repo_id"))
	if !ok {
		return
	}
	leases, _, err := s.store.ActiveCoordination(r.Context(), scopeKey, "agents/")
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to load the inbox")
		return
	}
	presence, err := s.store.FreshPresence(r.Context(), scopeKey, "")
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to load the inbox")
		return
	}
	visiblePresence := presence[:0]
	for _, p := range presence {
		if p.Resource != "agents/"+p.Session {
			continue
		}
		if agent.RunClaims != nil && (p.RepoID != agent.RunClaims.RepoID || !workspaceRunResourceVisible(p.Resource, p.Intent, agent.RunClaims)) {
			continue
		}
		if project != nil && !project.ShareIntents {
			p.Status = lifecycleStatusJSON(p.Status)
		}
		visiblePresence = append(visiblePresence, p)
	}
	var personNotices []store.PersonConflictNotice
	if agent.UserID != nil && agent.RunClaims == nil {
		personNotices, err = s.store.CoordinationPersonConflictNotices(r.Context(), scopeKey, *agent.UserID, 100)
		if err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to load the inbox")
			return
		}
	}
	if agent.RunClaims != nil {
		visible := leases[:0]
		for _, l := range leases {
			if workspaceRunResourceVisible(l.Resource, l.Intent, agent.RunClaims) {
				visible = append(visible, l)
			}
		}
		leases = visible
	}
	// Apply the same project disclosure policy as the active board before
	// deriving any questions, commands, test failures or approval details.
	leases = sanitizeProjectLeases(project, leases)
	items := store.InboxFromBoard(scopeKey, leases, visiblePresence, personNotices...)
	if project != nil {
		name := store.ProjectRepoName(project.CanonicalRepo)
		for i := range items {
			items[i].Repo = name
			// Notices live for seven days and may predate an opt-out. The
			// resource is shared for overlap detection, the free text is not.
			if !project.ShareIntents && items[i].Kind == "person_conflict" {
				items[i].Detail = "Your agents overlap on " + items[i].Resource
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

// POST /coordination/inbox/{id}/dismiss hides one person-level conflict notice.
func (s *Server) coordinationInboxDismiss(w http.ResponseWriter, r *http.Request) {
	agent := agentFrom(r)
	if agent.UserID == nil || agent.RunClaims != nil {
		http.NotFound(w, r)
		return
	}
	noticeID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	dismissed, err := s.store.DismissCoordinationPersonConflictNotice(r.Context(), noticeID, *agent.UserID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to dismiss the inbox item")
		return
	}
	if !dismissed {
		http.NotFound(w, r)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

var clockTime = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

// PUT /devices/quiet-hours — {token, start: "22:00", end: "07:30", time_zone:
// "Asia/Kolkata"} silences push on that phone in the window; empty start and
// end clear it. Items keep waiting in the inbox meanwhile.
func (s *Server) setQuietHours(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token    string `json:"token"`
		Start    string `json:"start"`
		End      string `json:"end"`
		TimeZone string `json:"time_zone"`
	}
	if err := decodeJSON(body(r), &req); err != nil || req.Token == "" {
		httpError(w, http.StatusBadRequest, "token is required")
		return
	}
	var start, end *string
	if req.Start != "" || req.End != "" {
		if !clockTime.MatchString(req.Start) || !clockTime.MatchString(req.End) || req.Start == req.End {
			httpError(w, http.StatusBadRequest, "start and end are different HH:MM times")
			return
		}
		if _, err := time.LoadLocation(req.TimeZone); err != nil || req.TimeZone == "" || req.TimeZone == "Local" {
			httpError(w, http.StatusBadRequest, "time_zone must be an IANA zone such as Asia/Kolkata")
			return
		}
		start, end = &req.Start, &req.End
	} else {
		req.TimeZone = ""
	}
	ok, err := s.store.SetPushQuietHours(r.Context(), coordinationScope(agentFrom(r)), req.Token, start, end, req.TimeZone)
	if err != nil {
		httpError(w, http.StatusBadRequest, "Couldn't save quiet hours: check the time zone")
		return
	}
	if !ok {
		httpError(w, http.StatusNotFound, "That device isn't registered for push")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
