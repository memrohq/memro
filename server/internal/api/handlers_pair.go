// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/memrohq/memro/server/internal/auth"
)

// Phone pairing by QR (#352): a signed-in screen shows a single-use token, the
// phone redeems it for its own session. The phone never shows a code for
// someone else to approve.
const (
	pairTokenTTL = 2 * time.Minute
	pairsPerHour = 20 // tokens created per person, and redeem attempts per address
)

// POST /auth/pair — a pairing token for the QR code. Signed-in sessions only.
func (s *Server) createPairToken(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if !requireSession(w, a) || a.UserID == nil {
		return
	}
	if !s.pairLimiter.Allow("create:" + a.UserID.String()) {
		httpError(w, http.StatusTooManyRequests, "Too many pairing codes. Try again later.")
		return
	}
	token, hash, err := auth.NewSessionToken()
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to create a pairing code")
		return
	}
	expires := time.Now().Add(pairTokenTTL)
	if err := s.store.CreatePairToken(r.Context(), hash, *a.UserID, a.TenantID, expires); err != nil {
		slog.Error("create pair token", "err", err)
		httpError(w, http.StatusInternalServerError, "Database error")
		return
	}
	s.audit(r, a, "device.pair_create", nil)
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "expires_at": expires})
}

// POST /auth/pair/status — whether this person's token has been used yet, so
// the QR screen can say "Phone connected".
func (s *Server) pairTokenStatus(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if !requireSession(w, a) || a.UserID == nil {
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	if err := readJSON(r, &req); err != nil || req.Token == "" {
		httpError(w, http.StatusBadRequest, "token is required")
		return
	}
	used, device, found, err := s.store.PairTokenStatus(r.Context(), auth.HashToken(req.Token), *a.UserID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Database error")
		return
	}
	if !found {
		httpError(w, http.StatusNotFound, "Unknown pairing code")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"used": used, "device_name": device})
}

// POST /auth/pair/redeem — the phone exchanges a scanned token for its own
// session. Public: the token is the credential.
func (s *Server) redeemPairToken(w http.ResponseWriter, r *http.Request) {
	if !s.pairLimiter.Allow("redeem:" + s.clientIP(r)) {
		httpError(w, http.StatusTooManyRequests, "Too many attempts. Try again later.")
		return
	}
	var req struct {
		Token      string `json:"token"`
		DeviceName string `json:"device_name"`
	}
	if err := readJSON(r, &req); err != nil || req.Token == "" {
		httpError(w, http.StatusBadRequest, "token is required")
		return
	}
	device := strings.TrimSpace(req.DeviceName)
	if r := []rune(device); len(r) > 60 {
		device = string(r[:60])
	}
	ctx := r.Context()
	userID, tenantID, email, ok, err := s.store.RedeemPairToken(ctx, auth.HashToken(req.Token), device)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Database error")
		return
	}
	if !ok {
		httpError(w, http.StatusUnauthorized, "This pairing code has expired or was already used. Show a new one.")
		return
	}
	if is, _, err := s.store.Suspended(ctx, &userID, tenantID); err == nil && is {
		httpError(w, http.StatusForbidden, "This account is suspended. Contact Memro.")
		return
	}
	token, hash, err := auth.NewSessionToken()
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to create session")
		return
	}
	if err := s.store.CreateSession(ctx, userID, tenantID, hash, time.Now().Add(sessionTTL)); err != nil {
		slog.Error("create paired session", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to create session")
		return
	}
	actor := Agent{UserID: &userID, TenantID: tenantID, Via: "session"}
	if id, err := s.store.GetIdentityByUser(ctx, userID); err == nil && id != nil {
		actor.ID = id.ID
	}
	if device == "" {
		device = "phone"
	}
	s.audit(r, actor, "device.pair", &device)
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "user_id": userID.String(), "email": email})
}
