// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package indexer_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/indexer"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Graph maintenance ages out loose associations but keeps the edges that
// record history, so search and Evolve still see them a month later (#125).
func TestPruneAssociationsKeepsHistoryEdges(t *testing.T) {
	pool := testdb.Pool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	tenant := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1, 'Prune Test', NOW(), NOW())`, tenant); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pool.Exec(context.Background(), `DELETE FROM tenants WHERE id = $1`, tenant) })
	agent := "prune-agent-" + uuid.NewString()[:8]
	if _, err := pool.Exec(ctx, `INSERT INTO agent_identities (id, tenant_id, created_at) VALUES ($1, $2, NOW())`, agent, tenant); err != nil {
		t.Fatal(err)
	}
	mem := func() uuid.UUID {
		id := uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility, created_at, entity_tags, confidence, last_accessed_at)
			VALUES ($1, $2, $3, 'm', 'semantic', 'private', NOW(), '{}', 1.0, NOW())`, id, agent, tenant); err != nil {
			t.Fatal(err)
		}
		return id
	}
	a, b := mem(), mem()
	month := time.Now().Add(-30 * 24 * time.Hour)
	edges := map[string]time.Time{"updates": month, "derives": month, "associated": month}
	for typ, at := range edges {
		if _, err := pool.Exec(ctx, `INSERT INTO memory_relations (id, tenant_id, source_memory_id, target_memory_id, relation_type, confidence, created_at, created_by)
			VALUES ($1, $2, $3, $4, $5, 0.8, $6, $7)`, uuid.New(), tenant, a, b, typ, at, agent); err != nil {
			t.Fatal(err)
		}
	}
	// A fresh association is still strong and must stay.
	if _, err := pool.Exec(ctx, `INSERT INTO memory_relations (id, tenant_id, source_memory_id, target_memory_id, relation_type, confidence, created_at, created_by)
		VALUES ($1, $2, $3, $4, 'associated', 0.8, NOW(), $5)`, uuid.New(), tenant, b, a, agent); err != nil {
		t.Fatal(err)
	}

	if err := indexer.PruneAssociations(ctx, store.New(pool)); err != nil {
		t.Fatal(err)
	}

	rows, err := pool.Query(ctx, `SELECT relation_type, source_memory_id = $2 FROM memory_relations WHERE tenant_id = $1 ORDER BY 1, 2`, tenant, a)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for rows.Next() {
		var typ string
		var old bool
		if err := rows.Scan(&typ, &old); err != nil {
			t.Fatal(err)
		}
		if old {
			typ += "(30d)"
		}
		got = append(got, typ)
	}
	want := []string{"associated", "derives(30d)", "updates(30d)"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("edges after pruning = %v, want %v", got, want)
	}
}
