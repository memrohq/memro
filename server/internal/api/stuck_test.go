// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"context"
	"net/http/httptest"
	"testing"
	"time"
)

func TestStuckScansRequireOptIn(t *testing.T) {
	// No store. Neither disabled scans nor out-of-scope requests may touch it.
	s := &Server{}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	s.RunStuckMonitor(ctx)
	if ctx.Err() != nil {
		t.Fatal("disabled monitor waited for cancellation")
	}
	for _, cfg := range []StuckConfig{{}, {Interval: time.Second, Scope: "agent:other"}} {
		s.stuck = cfg
		s.blockedClaim(httptest.NewRequest("POST", "/coordination/claim", nil), "agent:test", "test", "a", "db", "b", "exclusive")
		if items := s.scanStuck(t.Context(), "agent:test", nil, nil, nil); items == nil || len(items) != 0 {
			t.Fatalf("unexpected board entries for %+v: %v", cfg, items)
		}
	}
}
