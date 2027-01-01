// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/memrohq/memro/server/internal/store"
)

const (
	maxActivityPerPost = 50
	maxActivityText    = 2000
	maxReplyRunes      = 20_000
	replyTruncated     = "…truncated"
)

// GET /coordination/settings: whether this account shares agent activity.
func (s *Server) coordinationSettingsGet(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.coordinationReader(w, r)
	if !ok {
		return
	}
	on, err := s.store.ShareActivity(r.Context(), coordinationScope(agent))
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read settings")
		return
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"share_activity": on})
}

// PUT /coordination/settings {"share_activity": bool}: off also deletes the
// activity already shared.
func (s *Server) coordinationSettingsPut(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.coordinationReader(w, r)
	if !ok {
		return
	}
	if agent.Team != nil && !agent.teamCan(permPolicyManage) {
		httpError(w, http.StatusForbidden, "Your role in this team cannot manage activity settings")
		return
	}
	var req struct {
		ShareActivity *bool `json:"share_activity"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil || req.ShareActivity == nil {
		httpError(w, http.StatusBadRequest, "share_activity (true or false) is required")
		return
	}
	scopeKey := coordinationScope(agent)
	if err := s.store.SetShareActivity(r.Context(), scopeKey, *req.ShareActivity); err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to save settings")
		return
	}
	s.changed(scopeKey)
	writeRedactedJSON(w, http.StatusOK, map[string]any{"share_activity": *req.ShareActivity})
}

// POST /coordination/activity {"activity": [{"session", "kind", "text"}]}:
// what an agent is asked ("prompt"), does ("step") and says ("message"), from
// `memro run` or any hooked agent. Refused (403) unless the account shares activity.
func (s *Server) coordinationActivityPost(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Activity []store.Activity `json:"activity"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	if len(req.Activity) == 0 || len(req.Activity) > maxActivityPerPost {
		httpError(w, http.StatusBadRequest, "activity must hold 1 to 50 lines")
		return
	}
	agent, ok := s.coordinationReader(w, r)
	if !ok || !s.coordWriteAllowed(w, agent) {
		return
	}
	for i := range req.Activity {
		a := &req.Activity[i]
		if a.Kind != "prompt" && a.Kind != "step" && a.Kind != "message" {
			httpError(w, http.StatusBadRequest, "unknown kind "+strconv.Quote(a.Kind))
			return
		}
		a.Session = coordinationSession(r, agent, a.Session)
		if a.Kind == "message" {
			// Match the hook's Unicode limit after redaction, including the marker.
			if utf8.RuneCountInString(a.Text) > maxReplyRunes {
				a.Text = string([]rune(a.Text)[:maxReplyRunes-utf8.RuneCountInString(replyTruncated)]) + replyTruncated
			}
		} else if len(a.Text) > maxActivityText {
			a.Text = strings.ToValidUTF8(a.Text[:maxActivityText], "") // don't split a character
		}
	}
	scopeKey := coordinationScope(agent)
	ok, err := s.store.AddActivity(r.Context(), scopeKey, req.Activity)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to record activity")
		return
	}
	if !ok {
		httpError(w, http.StatusForbidden, "This account doesn't share agent activity (turn it on in the Memro app's settings)")
		return
	}
	s.changed(scopeKey)
	w.WriteHeader(http.StatusNoContent)
}

// GET /coordination/activity?session=<agent>&limit=: the agent's last day of
// activity, oldest first.
func (s *Server) coordinationActivityList(w http.ResponseWriter, r *http.Request) {
	agent, ok := s.coordinationReader(w, r)
	if !ok {
		return
	}
	session := r.URL.Query().Get("session")
	if session == "" {
		httpError(w, http.StatusBadRequest, "session is required")
		return
	}
	limit := 200
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			httpError(w, http.StatusBadRequest, "limit must be a positive number")
			return
		}
		limit = min(n, 1000)
	}
	items, err := s.store.ActivityOf(r.Context(), coordinationScope(agent), session, limit)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to list activity")
		return
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"activity": items})
}
