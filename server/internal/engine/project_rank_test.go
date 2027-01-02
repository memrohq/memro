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
			if r.MemoryID != other.String() && r.ProjectScoped != (r.MemoryID == mine.String()) {
				t.Fatalf("unexpected project scope for %s", r.MemoryID)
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
	// Global benchmark repetitions can otherwise take every slot before
	// the current project is preferred. Try a different project so the
	// original rank comparison above stays independent.
	decision := insert("Push notification retry policy: we decided to retry once on a 410 because the device token may have rotated.", "shop")
	for _, tc := range []struct {
		query        string
		wantDecision bool
	}{
		{"push notification retry", true},
		{"push notification retry benchmark", false},
	} {
		resp, err := eng.Search(ctx, domain.SearchQuery{AgentID: agentID, ProjectID: "shop", Query: tc.query, Limit: 1, Mode: "keyword"}, tenantID)
		if err != nil {
			t.Fatal(err)
		}
		if len(resp.Results) != 1 || (resp.Results[0].MemoryID == decision.String()) != tc.wantDecision ||
			(!tc.wantDecision && resp.Results[0].ProjectScoped) {
			t.Fatalf("top hit for %q: %+v", tc.query, resp.Results)
		}
	}
}

// CodeRabbit on #493: with two candidates, or a tie, a close project memory
// still comes first.
func TestSearchPrefersTheCurrentProjectInASmallPool(t *testing.T) {
	pool := testdb.Pool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	eng := engine.New(pool, embed.New("openai", "", "", "", "", 0), dummyIndexer{})
	for _, contents := range [][2]string{
		{"Deploy checklist for the release.", "Deploy checklist for the release."},               // a tie
		{"Deploy checklist for every release, deploy day.", "Deploy checklist for the release."}, // global matches a little better
	} {
		tenantID := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1, 'Small Pool Tenant', NOW(), NOW())`, tenantID); err != nil {
			t.Fatal(err)
		}
		defer pool.Exec(ctx, `DELETE FROM tenants WHERE id = $1`, tenantID)
		agentID := "small-agent-" + uuid.NewString()[:8]
		if _, err := pool.Exec(ctx, `INSERT INTO agent_identities (id, tenant_id, created_at) VALUES ($1, $2, NOW())`, agentID, tenantID); err != nil {
			t.Fatal(err)
		}
		mine := uuid.New()
		for i, id := range []uuid.UUID{uuid.New(), mine} {
			var project any
			if id == mine {
				project = "lookstay"
			}
			if _, err := pool.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility, created_at, document_date, entity_tags, confidence, last_accessed_at, project_id)
				VALUES ($1, $2, $3, $4, 'semantic', 'private', NOW(), NOW(), '{}', 1.0, NOW(), $5)`, id, agentID, tenantID, contents[i], project); err != nil {
				t.Fatal(err)
			}
		}
		resp, err := eng.Search(ctx, domain.SearchQuery{AgentID: agentID, Query: "deploy checklist release", Limit: 5, Mode: "keyword", ProjectID: "lookstay"}, tenantID)
		if err != nil {
			t.Fatal(err)
		}
		if len(resp.Results) != 2 || resp.Results[0].MemoryID != mine.String() {
			t.Fatalf("%q vs %q: the project memory should come first, got %+v", contents[0], contents[1], resp.Results)
		}
	}
}
