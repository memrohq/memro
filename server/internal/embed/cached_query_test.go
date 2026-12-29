// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package embed

import (
	"context"
	"testing"
	"time"
)

func TestCachedQueryOnlyCountsLiveHits(t *testing.T) {
	p := New("openai", "fixture", "fake", "", "http://127.0.0.1:1", 8)
	now := time.Now()
	p.cache.Set("live", "", []float32{1, 2}, 8, now)
	p.cache.Set("expired", "", []float32{3, 4}, 8, now.Add(-2*queryCacheTTL))
	ctx := t.Context()
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, ok := p.CachedQuery(canceled, "live"); ok {
		t.Fatal("canceled caller received a vector")
	}
	for _, key := range []string{"missing", "expired"} {
		if _, ok := p.CachedQuery(ctx, key); ok {
			t.Fatalf("unexpected hit on %q", key)
		}
	}
	if v, ok := p.CachedQuery(ctx, "live"); !ok || len(v) != 2 || v[0] != 1 {
		t.Fatalf("live lookup: %v, %v", v, ok)
	}
	if p.Hits.Load() != 1 || p.Misses.Load() != 0 || len(p.flights) != 0 {
		t.Fatalf("hits=%d misses=%d flights=%d", p.Hits.Load(), p.Misses.Load(), len(p.flights))
	}
}
