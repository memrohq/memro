// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

// StuckConfig enables detection for a server. A zero interval disables both
// timed scans and board-triggered notices. Scope restricts both paths to one
// coordination scope, so an isolated run never enumerates other accounts.
type StuckConfig struct {
	Interval time.Duration
	Scope    string
}

func (c StuckConfig) enabledFor(scope string) bool {
	return c.Interval > 0 && (c.Scope == "" || c.Scope == scope)
}

func (s *Server) scanStuck(ctx context.Context, scope string, leases []store.Lease, presence []store.Presence, intents []store.Intent) []store.Stuck {
	if !s.stuck.enabledFor(scope) {
		return []store.Stuck{}
	}
	items, changed, err := s.store.ScanStuck(ctx, scope, leases, presence, intents)
	if err != nil {
		slog.Warn("scan stuck agents", "err", err)
	}
	if changed {
		s.changed(scope)
	}
	if items == nil {
		return []store.Stuck{}
	}
	return boardWaitingReasons(items)
}

// A silent agent has no hook to run a timer. Scan independently of the
// board and notify stream subscribers when a finding first appears.
func (s *Server) RunStuckMonitor(ctx context.Context) {
	if s.stuck.Interval <= 0 {
		return
	}
	ticker := time.NewTicker(s.stuck.Interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if s.stuck.Scope != "" {
				s.checkStuck(ctx, s.stuck.Scope)
				continue
			}
			scopes, err := s.store.StuckScopes(ctx)
			if err != nil {
				slog.Warn("find waiting scopes", "err", err)
				continue
			}
			for _, scope := range scopes {
				if ctx.Err() != nil {
					return
				}
				s.checkStuck(ctx, scope)
			}
		}
	}
}

func (s *Server) checkStuck(ctx context.Context, scope string) {
	leases, intents, err := s.store.ActiveCoordination(ctx, scope, "")
	if err != nil {
		slog.Warn("read active agents", "err", err)
		return
	}
	presence, err := s.store.FreshPresence(ctx, scope, "")
	if err != nil {
		slog.Warn("read agent presence", "err", err)
		return
	}
	s.scanStuck(ctx, scope, leases, presence, intents)
}

func (s *Server) blockedClaim(r *http.Request, scope, agent, session, resource, holder, mode string) {
	if !s.stuck.enabledFor(scope) {
		return
	}
	if err := s.store.RecordBlockedClaim(r.Context(), scope, agent, session, resource, holder, mode); err != nil {
		slog.Warn("record blocked claim", "err", err)
		return
	}
	s.changed(scope)
}
