// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/testdb"
	"testing"
	"time"
)

func TestCurrentReplacementEligibility(t *testing.T) {
	ctx := t.Context()
	pool := testdb.Pool(t)
	e := New(pool, embed.New("openai", "fixture", "fixture", "", "http://127.0.0.1:1", 1), nil)
	tenant, agent, session, old, next := uuid.New(), uuid.NewString(), uuid.New(), uuid.New(), uuid.New()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO tenants(id,name) VALUES($1,'current')", tenant)
	defer pool.Exec(ctx, "DELETE FROM tenants WHERE id=$1", tenant)
	exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", agent, tenant)
	exec(`INSERT INTO memories(id,tenant_id,agent_id,session_id,content,memory_type,visibility,created_at) VALUES
 ($1,$3,$4,$5,'Quartz original','semantic','private',now()-interval '2 hours'),
 ($2,$3,$4,$5,'Quartz replacement','semantic','private',now()-interval '1 hour')`, old, next, tenant, agent, session)
	exec(`INSERT INTO memory_relations(id,tenant_id,source_memory_id,target_memory_id,relation_type,created_by) VALUES(gen_random_uuid(),$1,$2,$3,'updates',$4)`, tenant, next, old, agent)
	now := time.Now()
	q := domain.SearchQuery{AgentID: agent, Mode: "semantic", Query: "current Quartz", ValidAt: &now, ResolveContradictions: true, Limit: 10}
	insert := `INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding) VALUES($1,$2,$3,$4,$5,$6)`
	exec(insert, old, tenant, agent, "fixture", 2, "[1,0]")
	check := func(want uuid.UUID) {
		t.Helper()
		ids, _, err := e.semanticIDs(ctx, q, tenant, []float32{1, 0}, 10, make(map[uuid.UUID]bool))
		if err != nil || len(ids) != 1 || ids[0] != want {
			t.Errorf("semantic IDs %v want %v, error %v", ids, want, err)
		}
	}
	check(old)
	exec(insert, next, tenant, agent, "other", 2, "[1,0]")
	check(old)
	exec("UPDATE memory_embeddings SET model='fixture',dims=3,embedding='[1,0,0]' WHERE memory_id=$1", next)
	check(old)
	exec("UPDATE memory_embeddings SET dims=2,embedding='[1,0]' WHERE memory_id=$1", next)
	check(next)
	q.Mode = "keyword"
	ok, err := e.searchableIDs(ctx, q, tenant, []uuid.UUID{old, next})
	if err != nil || ok[old] || !ok[next] {
		t.Errorf("graph candidates %v, %v", ok, err)
	}
	q.ContextMode = "session"
	r, err := e.Search(ctx, q, tenant)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range r.Contexts {
		for _, i := range c.Items {
			if i.MemoryID == old.String() && i.IsSuperseded && i.SupersededBy != nil && *i.SupersededBy == next.String() {
				return
			}
		}
	}
	t.Fatalf("missing superseded neighbor %+v", r.Contexts)
}
