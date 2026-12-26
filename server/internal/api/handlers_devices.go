// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/memrohq/memro/server/internal/push"
)

// POST /devices: the mobile app registers this phone's push token, so it is
// told when one of the account's agents waits for the user.
func (s *Server) registerDevice(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token    string `json:"token"`
		Platform string `json:"platform"`
	}
	if err := decodeJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	req.Token = strings.TrimSpace(req.Token)
	if req.Token == "" || len(req.Token) > 4096 {
		httpError(w, http.StatusBadRequest, "token is required (at most 4096 characters)")
		return
	}
	if req.Platform != "ios" && req.Platform != "android" {
		httpError(w, http.StatusBadRequest, `platform must be "ios" or "android"`)
		return
	}
	if err := s.store.SavePushDevice(r.Context(), coordinationScope(agentFrom(r)), req.Token, req.Platform); err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to register device")
		return
	}
	// A registered phone receives agents' task text, so record who added it. Never the token.
	s.auditChange(r, agentFrom(r), "device.push.register", nil, nil, map[string]any{"platform": req.Platform}, "")
	w.WriteHeader(http.StatusNoContent)
}

// pushIfStatus notifies registered devices once when an agent starts waiting or finishes.
// Deleting a device from /devices opts it out; without registered tokens nothing is sent.
func (s *Server) pushIfStatus(scopeKey, resource string, raw json.RawMessage) {
	session, ok := strings.CutPrefix(resource, "agents/")
	if s.push == nil || !ok || !json.Valid(raw) {
		return
	}
	var status struct {
		State      string `json:"state"`
		StateSince string `json:"state_since"`
		Task       string `json:"task"`
		Summary    string `json:"summary"`
	}
	if json.Unmarshal(raw, &status) != nil {
		return
	}
	state := status.State
	if state != "waiting_for_you" && state != "finished" {
		return
	}
	key := status.StateSince
	if key == "" {
		key = status.Task + "|" + status.Summary
	}
	if key == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if claimed, err := s.store.ClaimPushNotice(ctx, scopeKey, session, state, key); err != nil || !claimed {
			if err != nil {
				slog.Error("push agent transition", "err", err)
			}
			return
		}
		tokens, err := s.store.PushTokens(ctx, scopeKey)
		if err != nil {
			slog.Error("push tokens", "err", err)
			return
		}
		title, message := session+" finished", status.Summary
		if state == "waiting_for_you" {
			title, message = session+" needs you", status.Task
		}
		if message == "" {
			message = status.Task
		}
		for _, token := range tokens {
			if err := s.push.Send(ctx, token, title, message, map[string]string{"session": session, "state": state}); errors.Is(err, push.ErrUnregistered) {
				_ = s.store.DeletePushDevice(ctx, "", token)
			} else if err != nil {
				slog.Warn("push", "err", err)
			}
		}
	}()
}

// DELETE /devices: the app signs out on this phone.
func (s *Server) unregisterDevice(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token string `json:"token"`
	}
	if err := decodeJSON(body(r), &req); err != nil || req.Token == "" {
		httpError(w, http.StatusBadRequest, "token is required")
		return
	}
	if err := s.store.DeletePushDevice(r.Context(), coordinationScope(agentFrom(r)), req.Token); err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to remove device")
		return
	}
	s.audit(r, agentFrom(r), "device.push.unregister", nil)
	w.WriteHeader(http.StatusNoContent)
}

// statusTags are the " [checkout] [herdr …]" tags the hooks append to a status.
var statusTags = regexp.MustCompile(`( \[[^\]]+\])+$`)

// waitPushEvery keeps an agent that stays waiting from buzzing the phone again.
const waitPushEvery = 10 * time.Minute

// pushIfWaiting tells the account's phones when an agent's status (a lease on
// agents/<session>, set by the hooks) turns to "waiting for you".
func (s *Server) pushIfWaiting(scopeKey, resource, intent string) {
	session, ok := strings.CutPrefix(resource, "agents/")
	if s.push == nil || !ok || !strings.HasPrefix(intent, "waiting for you") {
		return
	}
	// "waiting for you · repo — task" → "repo — task"
	what := strings.TrimSpace(strings.TrimPrefix(statusTags.ReplaceAllString(intent, ""), "waiting for you"))
	what = strings.TrimSpace(strings.TrimPrefix(what, "·"))
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		// Shared by every server instance, so a phone buzzes once per wait.
		if ok, err := s.store.ClaimPushWait(ctx, scopeKey, session, waitPushEvery); err != nil || !ok {
			if err != nil {
				slog.Error("push wait", "err", err)
			}
			return
		}
		tokens, err := s.store.PushTokens(ctx, scopeKey)
		if err != nil {
			slog.Error("push tokens", "err", err)
			return
		}
		data := map[string]string{"session": session}
		// A `memro run` agent asking to run something ("Approve: …") reads yes or no:
		// the app offers Approve and Deny on the notification for it.
		if strings.Contains(what, "Approve: ") {
			data["category"] = "MEMRO_APPROVAL"
		}
		for _, t := range tokens {
			err := s.push.Send(ctx, t, session+" is waiting for you", what, data)
			if errors.Is(err, push.ErrUnregistered) {
				_ = s.store.DeletePushDevice(ctx, "", t)
			} else if err != nil {
				slog.Warn("push", "err", err)
			}
		}
	}()
}
