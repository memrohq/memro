// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/testdb"
)

type candidateProbe struct{ linkDB }

var errCandidatesQueried = errors.New("candidate lookup")

func (candidateProbe) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errCandidatesQueried
}

func TestUpdateCandidateEligibility(t *testing.T) {
	project, empty := "shop", ""
	paragraph := "The billing service uses Redis. It moved from MySQL to Redis."
	for _, tc := range []struct {
		name, content, status string
		project               *string
		associate, lookup     bool
	}{
		{"unscoped paragraph", paragraph, "", nil, false, false},
		{"empty project", paragraph, "confirmed", &empty, false, false},
		{"unpunctuated", strings.Repeat("billing ", 100), "", nil, false, false},
		{"short fact", "The billing contact is Ana", "", nil, false, true},
		{"project decision", paragraph, "", &project, false, true},
		{"dated heading", "Shop (2026-01-01): " + paragraph, "", nil, false, true},
		{"full graph", paragraph, "", nil, true, true},
		{"planned", "The billing contact is Ana", "planned", &project, false, false},
		{"planned associations", paragraph, "planned", &project, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := &domain.Memory{Content: tc.content, ProjectID: tc.project, EntityTags: []string{"billing"}}
			m.FactStatus = tc.status
			cfg := DefaultLinkerConfig()
			cfg.UpdatesOnly = !tc.associate
			for _, background := range []bool{false, true} {
				var collect func(uuid.UUID, uuid.UUID, float32, json.RawMessage)
				if background {
					collect = func(uuid.UUID, uuid.UUID, float32, json.RawMessage) {}
				}
				err := linkEntities(t.Context(), candidateProbe{}, m, cfg, collect, "fixture-model")
				if (tc.lookup && err != errCandidatesQueried) || (!tc.lookup && err != nil) {
					t.Fatalf("background=%v want lookup=%v, got %v", background, tc.lookup, err)
				}
			}
		})
	}
}

func BenchmarkUnscopedExchangeLinking(b *testing.B) {
	pool := testdb.Pool(b)
	ctx := b.Context()
	tenant, agent := uuid.New(), uuid.NewString()
	if _, err := pool.Exec(ctx, "INSERT INTO tenants(id,name) VALUES ($1,'linker benchmark')", tenant); err != nil {
		b.Fatal(err)
	}
	defer pool.Exec(context.Background(), "DELETE FROM tenants WHERE id=$1", tenant)
	if _, err := pool.Exec(ctx, "INSERT INTO agent_identities(id, tenant_id) VALUES ($1,$2)", agent, tenant); err != nil {
		b.Fatal(err)
	}
	content := "User: What is the billing policy?\nAssistant: " + strings.Repeat("Invoices are due after thirty days. ", 60)
	if _, err := pool.Exec(ctx, `INSERT INTO memories(id,agent_id,tenant_id,content,memory_type,visibility,created_at,entity_tags,confidence,last_accessed_at)
		SELECT gen_random_uuid(),$1,$2,$3::text || i,'episodic','private',NOW(),'{}',1,NOW() FROM generate_series(1,240) i`, agent, tenant, content); err != nil {
		b.Fatal(err)
	}
	m := &domain.Memory{ID: uuid.New(), AgentID: agent, TenantID: tenant, Content: content, MemoryType: domain.Episodic}
	cfg := DefaultLinkerConfig()
	cfg.UpdatesOnly = true
	for b.Loop() {
		if err := linkEntities(ctx, pool, m, cfg, nil, ""); err != nil {
			b.Fatal(err)
		}
	}
}
