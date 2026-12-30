// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"testing"
	"time"
)

func TestAgentRateLimitKeyUsesRoutePatternAndBoundsSession(t *testing.T) {
	pattern := "POST /coordination/tasks/{id}/transition"
	longSessionA := "window:" + string(make([]byte, 512)) + "a"
	longSessionB := "window:" + string(make([]byte, 512)) + "b"
	keyA := agentRateLimitKey("agent", pattern, longSessionA)
	if got := agentRateLimitKey("agent", pattern, longSessionA); got != keyA {
		t.Fatalf("rate limit key is unstable: %q != %q", got, keyA)
	}
	if keyA == agentRateLimitKey("agent", pattern, longSessionB) {
		t.Fatal("different long sessions collided in the rate limit key")
	}
	if len(keyA) > 160 {
		t.Fatalf("rate limit key retained an unbounded session id: %d bytes", len(keyA))
	}
}

func TestRateLimiterKeepsEntryCountBounded(t *testing.T) {
	limiter := NewRateLimiter(2, time.Minute)
	limiter.maxEntries = 2
	if !limiter.Allow("first") || !limiter.Allow("second") {
		t.Fatal("initial keys should be allowed")
	}
	for range 100 {
		if limiter.Allow("new-key") {
			t.Fatal("new key was allowed after limiter capacity was reached")
		}
	}
	if got := len(limiter.hits); got != 2 {
		t.Fatalf("limiter retained %d keys, want cap 2", got)
	}
}

func TestRateLimiterCapacitySkipsNewSessionKeysWithoutLockingOutOtherAgents(t *testing.T) {
	s := &Server{
		agentLimiter:        NewRateLimiter(2, time.Minute),
		sessionLimiter:      NewRateLimiter(2, time.Minute),
		coordinationLimiter: NewRateLimiter(2, time.Minute),
	}
	s.sessionLimiter.maxEntries = 2
	if !s.sessionLimiter.AllowSession("agent-a:route:session-1") || !s.sessionLimiter.AllowSession("agent-a:route:session-2") {
		t.Fatal("initial sessions should be allowed")
	}
	if !s.sessionLimiter.AllowSession("agent-a:route:session-flood") {
		t.Fatal("a new session key should be skipped when the global map is full")
	}
	if len(s.sessionLimiter.hits) != 2 {
		t.Fatalf("session limiter retained %d keys, want cap 2", len(s.sessionLimiter.hits))
	}
	if !s.sessionLimiter.AllowSession("agent-b:route:first-session") {
		t.Fatal("one agent's session-key flood locked out another agent")
	}
	// These are the same Server limiter instances the middleware applies after
	// the session check. Saturating session state must not consume agent keys.
	if !s.agentLimiter.Allow("agent-b:route") {
		t.Fatal("session-key flood locked out another agent's agent-level key")
	}
	if !s.coordinationLimiter.Allow("agent-b:coordination") {
		t.Fatal("session-key flood locked out another agent's coordination key")
	}
	if !s.coordinationLimiter.Allow("agent-a:coordination") || !s.coordinationLimiter.Allow("agent-a:coordination") || s.coordinationLimiter.Allow("agent-a:coordination") {
		t.Fatal("coordination-wide per-agent limit was bypassed")
	}
}
