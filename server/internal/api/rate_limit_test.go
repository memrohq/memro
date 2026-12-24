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
