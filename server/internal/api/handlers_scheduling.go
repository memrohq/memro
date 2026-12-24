// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"strings"

	"github.com/memrohq/memro/server/internal/store"
)

// POST /coordination/workers/budget is sent after task completion to update
// quota, task-type cost history, and the worker's drain state.
func (s *Server) coordinationWorkerBudget(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	var report store.WorkerBudgetReport
	if err := decodeRedactedJSON(body(r), &report); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid worker budget report")
		return
	}
	for _, value := range []*string{&report.WorkerID, &report.Machine, &report.Session, &report.LastTaskType, &report.LastTaskOutcome} {
		*value = safeTaskText(*value)
	}
	if report.Session != taskSession(r, a) {
		httpError(w, http.StatusForbidden, "session must match the authenticated session")
		return
	}
	tool, _, hasTool := strings.Cut(report.Session, ":")
	if hasTool && tool != report.Tool {
		httpError(w, http.StatusBadRequest, "tool must match the authenticated session")
		return
	}
	switch report.Tool {
	case "codex", "claude":
	default:
		httpError(w, http.StatusBadRequest, "tool must be codex or claude")
		return
	}
	state, reassigned, err := s.store.ReportWorkerBudget(r.Context(), coordinationScope(a), report)
	if err == store.ErrWorkerNotFound {
		httpError(w, http.StatusNotFound, "Worker is not registered")
		return
	}
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.changed(coordinationScope(a))
	writeRedactedJSON(w, http.StatusOK, map[string]any{"worker": state, "reassigned_tasks": reassigned})
}

func (s *Server) coordinationWorkerBudgets(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	workers, err := s.store.WorkerBudgetStates(r.Context(), coordinationScope(a))
	if err != nil {
		taskInternalError(w, "Failed to read worker budgets", err)
		return
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"workers": workers})
}
