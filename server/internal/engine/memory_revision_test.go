// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

func TestOldSearchFinishingAfterInvalidationCannotRepublish(t *testing.T) {
	old, current, tenant := uuid.New(), uuid.New(), uuid.New()
	q := domain.SearchQuery{AgentID: "writer", Query: "anything", Limit: 5}
	c := NewResultCache()
	c.InvalidateAgent(q.AgentID)
	// Simulate a reader that started before the change and finished after it.
	c.Set(q, tenant, &domain.SearchResponse{Total: 1}, old)
	c.SetGraph(q.AgentID, tenant, 10, &GraphView{}, old)
	if _, ok := c.Get(q, tenant, current); ok {
		t.Fatal("accepted stale search")
	}
	if _, ok := c.GetGraph(q.AgentID, tenant, 10, current); ok {
		t.Fatal("accepted stale graph")
	}
}
