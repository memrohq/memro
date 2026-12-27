// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/testdb"
)

// #492: recall in a project ranks that project's memories above global ones
// that match about as well, and still never returns another project's.
func TestSearchPrefersTheCurrentProject(t *testing.T) {
	pool := testdb.Pool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	eng := engine.New(pool, embed.New("openai", "", "", "", "", 0), dummyIndexer{}) // keyword search
	tenantID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1, 'Project Rank Tenant', NOW(), NOW())`, tenantID); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(ctx, `DELETE FROM tenants WHERE id = $1`, tenantID)
	agentID := "rank-agent-" + uuid.NewString()[:8]
	if _, err := pool.Exec(ctx, `INSERT INTO agent_identities (id, tenant_id, created_at) VALUES ($1, $2, NOW())`, agentID, tenantID); err != nil {
		t.Fatal(err)
	}
	insert := func(content string, project any) uuid.UUID {
		id := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility, created_at, document_date, entity_tags, confidence, last_accessed_at, project_id)
			VALUES ($1, $2, $3, $4, 'semantic', 'private', NOW(), NOW(), '{}', 1.0, NOW(), $5)`, id, agentID, tenantID, content, project); err != nil {
			t.Fatal(err)
		}
		return id
	}
	for i := range 8 {
		insert(fmt.Sprintf("Push notification retry benchmark %d: notification delivery retry timings for the push service.", i), nil)
	}
	other := insert("Push notification retry rules for another app's push notification retry.", "other-app")
	mine := insert("Push notification work: retry once on a 410.", "lookstay")

	rank := func(project string) int {
		resp, err := eng.Search(ctx, domain.SearchQuery{AgentID: agentID, Query: "push notification retry", Limit: 10, Mode: "keyword", ProjectID: project}, tenantID)
		if err != nil {
			t.Fatal(err)
		}
		at := -1
		for i, r := range resp.Results {
			if r.MemoryID == other.String() && project == "lookstay" {
				t.Fatalf("another project's memory was returned: %s", r.Content)
			}
			if r.MemoryID == mine.String() {
				at = i
			}
		}
		return at
	}
	without, with := rank(""), rank("lookstay")
	if with < 0 || without < 0 || with > without-3 || with > 4 {
		t.Fatalf("project memory rank: %d without the project, %d with it; want it at least 3 places higher and in the top 5", without, with)
	}
}
