// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"context"
	"log/slog"
	"net/http"
	"strings"

	"github.com/google/uuid"
)

// DELETE /account {"confirm": email} deletes the signed-in person's account:
// their agents with every memory and file, their keys, sessions, phones and
// personal coordination data. Sessions only, so a key leaked from a tool's
// config can't do it.
func (s *Server) deleteAccount(w http.ResponseWriter, r *http.Request) {
	a, ctx := agentFrom(r), r.Context()
	if !requireSession(w, a) || a.UserID == nil {
		return
	}
	id := *a.UserID
	d, err := s.store.AdminUserDetail(ctx, id)
	if err != nil || d == nil {
		slog.Error("delete account: read user", "err", err)
		httpError(w, http.StatusInternalServerError, "Database error")
		return
	}
	var req struct {
		Confirm string `json:"confirm"`
	}
	_ = decodeJSON(body(r), &req)
	if !strings.EqualFold(strings.TrimSpace(req.Confirm), d.Email) {
		httpError(w, http.StatusBadRequest, "Type your account's email address to confirm")
		return
	}
	if d.Staff {
		httpError(w, http.StatusConflict, "Ask another staff member to remove your staff rights first")
		return
	}
	orgs, err := s.store.SoleOwnerOrgs(ctx, id)
	if err != nil {
		slog.Error("delete account: read organisations", "err", err)
		httpError(w, http.StatusInternalServerError, "Database error")
		return
	}
	if len(orgs) > 0 {
		httpError(w, http.StatusConflict, "You are the only owner of "+strings.Join(orgs, ", ")+". Make someone else an owner first, or contact support to delete it.")
		return
	}
	if s.accountGuard != nil {
		reason, err := s.accountGuard.BlockDeletion(ctx, id)
		if err != nil {
			slog.Error("delete account: guard", "err", err)
			httpError(w, http.StatusInternalServerError, "Couldn't check your account. Try again.")
			return
		}
		if reason != "" {
			httpError(w, http.StatusConflict, reason)
			return
		}
	}
	if _, err := s.deleteUserData(ctx, id); err != nil {
		slog.Error("delete account", "err", err)
		httpError(w, http.StatusInternalServerError, "Couldn't delete everything. Try again.")
		return
	}
	resource := id.String() // not the email: the person asked to be forgotten
	s.audit(r, a, "account.delete", &resource)
	w.WriteHeader(http.StatusNoContent)
}

// deleteUserData deletes a person with their agents' memories and files. The
// person goes last, so a failure part way leaves them able to try again. It
// returns how many agents they had.
func (s *Server) deleteUserData(ctx context.Context, id uuid.UUID) (int, error) {
	agents, err := s.store.UserAgents(ctx, id)
	if err != nil {
		return 0, err
	}
	for _, agent := range agents {
		if err := s.deleteAgentData(ctx, agent); err != nil {
			return 0, err
		}
	}
	_, err = s.store.DeleteUser(ctx, id)
	return len(agents), err
}
