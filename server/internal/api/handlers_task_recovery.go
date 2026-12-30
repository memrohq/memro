// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"errors"
	"net/http"

	"github.com/memrohq/memro/server/internal/store"
)

func (s *Server) coordinationTaskRecoveryPreview(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok || !s.taskReadAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	t, err := s.store.GetTask(r.Context(), coordinationScope(a), id)
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to read task", err)
		return
	}
	scope, _, ok := s.coordinationProjectScope(w, r, a, t.Repo)
	if !ok {
		return
	}
	preview, err := s.store.PreviewTaskRecovery(r.Context(), t, scope)
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		httpError(w, 409, "Task changed. Refresh the preview.")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to inspect task activity", err)
		return
	}
	writeRedactedJSON(w, 200, preview)
}
