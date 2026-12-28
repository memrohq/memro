// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

// A task named to an agent that has gone away would wait forever: tell the
// agent that created it, once, how to hand it to someone else (#515).
const (
	orphanGrace    = 30 * time.Minute
	orphanInterval = 5 * time.Minute
)

func (s *Server) RunOrphanedTasks(ctx context.Context) {
	ticker := time.NewTicker(orphanInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		s.reportOrphanedTasks(ctx, orphanGrace)
	}
}

func (s *Server) reportOrphanedTasks(ctx context.Context, grace time.Duration) int {
	tasks, err := s.store.ClaimOrphanedTasks(ctx, grace, 100)
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("orphaned tasks", "err", err)
		}
		return 0
	}
	for _, t := range tasks {
		title := t.Title
		if len(title) > 120 {
			title = title[:120] + "…"
		}
		msg := safeTaskText(fmt.Sprintf("Task %s (%s) is assigned to %s, which has had no live status for %s. Hand it to another agent: npx memro-cli task assign %s <agent>, or any:<tool> for the next free one.",
			t.ID, title, t.Assignee, grace.Round(time.Minute), t.ID))
		if _, err := s.store.LogIntent(ctx, t.ScopeKey, "inbox/"+t.Creator, "memro", "memro", msg, 2*time.Hour, false); err != nil {
			slog.Warn("orphaned task notice", "task", t.ID, "err", err)
			continue
		}
		s.changed(t.ScopeKey)
	}
	return len(tasks)
}
