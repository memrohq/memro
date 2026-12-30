// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"strconv"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

func BenchmarkRecallCache(b *testing.B) {
	for _, size := range []int{10, 100, 1000} {
		b.Run(strconv.Itoa(size), func(b *testing.B) {
			c := NewResultCache()
			resp := &domain.SearchResponse{Total: 1, Results: []domain.SearchResult{{Content: "a cached memory"}}}
			q := domain.SearchQuery{Query: "project"}
			for i := range size {
				q.AgentID = strconv.Itoa(i)
				c.Set(q, uuid.Nil, resp, uuid.Nil)
			}
			b.Run("invalidateOneAndRefill", func(b *testing.B) {
				for b.Loop() {
					c.InvalidateAgent(q.AgentID)
					c.Set(q, uuid.Nil, resp, uuid.Nil)
				}
			})
			b.Run("hit", func(b *testing.B) {
				for b.Loop() {
					if _, ok := c.Get(q, uuid.Nil, uuid.Nil); !ok {
						b.Fatal("miss")
					}
				}
			})
			if size == resultCacheMax {
				b.Run("evict", func(b *testing.B) {
					for i := 0; b.Loop(); i++ {
						q.AgentID = strconv.Itoa(i + size)
						c.Set(q, uuid.Nil, resp, uuid.Nil)
					}
				})
			}
		})
	}
}

func TestRecallCachePayload(t *testing.T) {
	text := "1234567890"
	r := &domain.SearchResponse{Results: []domain.SearchResult{{Content: text, AssetURL: &text}}, Ledger: &text,
		Contexts: []domain.SearchContext{{Items: []domain.ContextItem{{Content: text}}}}}
	if n := responseBytes(r); n != 40 {
		t.Fatalf("charged %d bytes", n)
	}
	c := NewResultCache()
	tenant, rev := uuid.New(), uuid.New()
	a, b := domain.SearchQuery{AgentID: "one"}, domain.SearchQuery{AgentID: "two"}
	c.Set(a, tenant, r, rev)
	c.Set(b, tenant, r, rev)
	c.InvalidateAgent(a.AgentID)
	if _, ok := c.Get(a, tenant, rev); ok {
		t.Fatal("stale entry")
	}
	if _, ok := c.Get(b, tenant, rev); !ok {
		t.Fatal("unrelated entry lost")
	}
}
