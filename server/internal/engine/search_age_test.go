// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Long-term memory: a rule saved months ago is still found. Search had a
// 90-day cutoff that hid every older memory (ADR 0036, P0).
func TestSearchFindsMemoriesOfAnyAge(t *testing.T) {
	pool := testdb.Pool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	eng := engine.New(pool, embed.New("openai", "", "", "", "", 0), dummyIndexer{}) // no API key: keyword search

	tenantID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1, 'Age Test Tenant', NOW(), NOW())`, tenantID); err != nil {
		t.Fatalf("insert tenant: %v", err)
	}
	defer pool.Exec(ctx, `DELETE FROM tenants WHERE id = $1`, tenantID)
	agentID := "age-agent-" + uuid.NewString()[:8]
	if _, err := pool.Exec(ctx, `INSERT INTO agent_identities (id, tenant_id, created_at) VALUES ($1, $2, NOW())`, agentID, tenantID); err != nil {
		t.Fatalf("insert agent: %v", err)
	}
	old := time.Now().AddDate(0, 0, -200)
	if _, err := pool.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility, created_at, document_date, entity_tags, confidence, last_accessed_at)
		VALUES ($1, $2, $3, 'Never deploy the billing service on Fridays.', 'semantic', 'private', $4, $4, '{}', 1.0, $4)`, uuid.New(), agentID, tenantID, old); err != nil {
		t.Fatalf("insert memory: %v", err)
	}
	for _, mode := range []string{"keyword", "hybrid"} {
		resp, err := eng.Search(ctx, domain.SearchQuery{AgentID: agentID, Query: "deploy billing Fridays", Limit: 5, Mode: mode}, tenantID)
		if err != nil {
			t.Fatalf("%s search: %v", mode, err)
		}
		if len(resp.Results) != 1 {
			t.Errorf("%s: a memory saved 200 days ago should be found, got %d results", mode, len(resp.Results))
		}
	}
}
