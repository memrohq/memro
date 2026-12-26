// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"errors"
	"net/http"
	"strings"

	"github.com/memrohq/memro/server/internal/store"
)

func spendPersonID(a Agent) string {
	if a.UserID != nil {
		return a.UserID.String()
	}
	return a.EndUser
}

func (s *Server) coordinationSpendLimits(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	scope := coordinationScope(a)
	if r.Method == http.MethodGet {
		if !s.taskReadAllowed(w, a) {
			return
		}
		limits, err := s.store.SpendLimits(r.Context(), scope)
		if err != nil {
			taskInternalError(w, "Failed to read spend limits", err)
			return
		}
		writeRedactedJSON(w, http.StatusOK, map[string]any{"limits": limits})
		return
	}
	if !s.humanSession(w, a) {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	var limit store.SpendLimit
	if err := decodeRedactedJSON(body(r), &limit); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid spend limit")
		return
	}
	limit.Subject = safeTaskText(strings.TrimSpace(limit.Subject))
	limit.Project = safeTaskText(strings.TrimSpace(limit.Project))
	if limit.Kind == "person" {
		if a.UserID == nil {
			httpError(w, http.StatusForbidden, "A signed-in user is required for a personal spend limit")
			return
		}
		if limit.Subject == "" {
			limit.Subject = a.UserID.String()
		}
		if limit.Subject != a.UserID.String() && !a.teamCan(permPolicyManage) {
			httpError(w, http.StatusForbidden, "You can only set your own personal spend limit")
			return
		}
	}
	if (limit.Kind == "org" || limit.Kind == "project") && a.Team != nil && !a.teamCan(permPolicyManage) {
		httpError(w, http.StatusForbidden, "Spend policy management permission is required")
		return
	}
	if limit.WarningPercent == 0 {
		limit.WarningPercent = 80
	}
	if err := s.store.SetSpendLimit(r.Context(), scope, limit); err != nil {
		if errors.Is(err, store.ErrSpendValidation) {
			httpError(w, http.StatusBadRequest, err.Error())
		} else {
			taskInternalError(w, "Failed to save spend limit", err)
		}
		return
	}
	s.changed(scope)
	writeRedactedJSON(w, http.StatusOK, limit)
}

func (s *Server) coordinationSpendCheck(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	var req store.SpendRequest
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid spend check")
		return
	}
	req.AgentID = a.ID
	req.PersonID = spendPersonID(a)
	req.RunID = safeTaskText(req.RunID)
	req.Project = safeTaskText(req.Project)
	req.TaskID = safeTaskText(req.TaskID)
	decision, err := s.store.CheckSpend(r.Context(), coordinationScope(a), req)
	if err != nil {
		if errors.Is(err, store.ErrSpendValidation) {
			httpError(w, http.StatusBadRequest, err.Error())
		} else {
			taskInternalError(w, "Failed to check spend limit", err)
		}
		return
	}
	status := http.StatusOK
	if !decision.Allowed {
		status = http.StatusPaymentRequired
	}
	writeRedactedJSON(w, status, decision)
}

func (s *Server) coordinationSpendReport(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	var req store.SpendRequest
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid spend report")
		return
	}
	req.AgentID = a.ID
	req.PersonID = spendPersonID(a)
	req.EventID = safeTaskText(req.EventID)
	req.RunID = safeTaskText(req.RunID)
	req.Project = safeTaskText(req.Project)
	req.TaskID = safeTaskText(req.TaskID)
	decision, err := s.store.RecordSpend(r.Context(), coordinationScope(a), req)
	if err != nil {
		if errors.Is(err, store.ErrSpendValidation) {
			httpError(w, http.StatusBadRequest, err.Error())
		} else {
			taskInternalError(w, "Failed to record spend", err)
		}
		return
	}
	status := http.StatusOK
	if !decision.Allowed {
		status = http.StatusPaymentRequired
	}
	writeRedactedJSON(w, status, decision)
}

func (s *Server) coordinationSpendToday(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	totals, err := s.store.SpendToday(r.Context(), coordinationScope(a))
	if err != nil {
		taskInternalError(w, "Failed to read today's spend", err)
		return
	}
	writeRedactedJSON(w, http.StatusOK, totals)
}

// POST /coordination/spend/reserve sets a request's estimate aside before a
// model gateway forwards it (#380); 402 when it doesn't fit. A later report
// with the same reservation_id settles it; /release drops it.
func (s *Server) coordinationSpendReserve(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	var req store.SpendRequest
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid spend reservation")
		return
	}
	req.AgentID = a.ID
	req.PersonID = spendPersonID(a)
	req.ReservationID = safeTaskText(req.ReservationID)
	req.RunID = safeTaskText(req.RunID)
	req.Project = safeTaskText(req.Project)
	req.TaskID = safeTaskText(req.TaskID)
	decision, err := s.store.ReserveSpend(r.Context(), coordinationScope(a), req)
	if err != nil {
		if errors.Is(err, store.ErrSpendValidation) {
			httpError(w, http.StatusBadRequest, err.Error())
		} else {
			taskInternalError(w, "Failed to reserve spend", err)
		}
		return
	}
	status := http.StatusOK
	if !decision.Allowed {
		status = http.StatusPaymentRequired
	}
	writeRedactedJSON(w, status, decision)
}

// POST /coordination/spend/release drops the caller's reservation.
func (s *Server) coordinationSpendRelease(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	var req struct {
		ReservationID string `json:"reservation_id"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid spend release")
		return
	}
	if err := s.store.ReleaseSpend(r.Context(), coordinationScope(a), a.ID, safeTaskText(req.ReservationID)); err != nil {
		if errors.Is(err, store.ErrSpendValidation) {
			httpError(w, http.StatusBadRequest, err.Error())
		} else {
			taskInternalError(w, "Failed to release spend", err)
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
