// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestCachedHybridSharesScope(t *testing.T) {
	ctx := t.Context()
	db := testdb.Pool(t)
	cfg := db.Config()
	cfg.MaxConns = 1
	cfg.MinConns = 0
	trace := new(selectionTrace)
	cfg.ConnConfig.Tracer = trace
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		fmt.Fprint(w, `{"data":[{"embedding":[1,2]}]}`)
	}))
	defer host.Close()
	provider := embed.New("openai", "fixture", "fake", "", host.URL, 16)
	tenant, agent := uuid.New(), uuid.NewString()
	kw, sem := uuid.New(), uuid.New()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO tenants(id,name) VALUES($1,'hybrid')", tenant)
	defer db.Exec(ctx, "DELETE FROM tenants WHERE id=$1", tenant)
	exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", agent, tenant)
	exec(`INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility) VALUES
 ($1,$3,$4,'Quartz Tuesday','semantic','private'),
 ($2,$3,$4,'Mineral deposit','semantic','private')`, kw, sem, tenant, agent)
	exec(`INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 VALUES($1,$2,$3,$4,2,'[1,2]')`, sem, tenant, agent, provider.Model())
	search := func() ([]string, int32) {
		t.Helper()
		// Share only the query vector. A result-cache hit would skip retrieval.
		e := engine.New(pool, provider, nil)
		trace.total.Store(0)
		resp, err := e.Search(ctx, domain.SearchQuery{AgentID: agent, Mode: "hybrid", Query: "Quartz", Limit: 2}, tenant)
		if err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, r := range resp.Results {
			ids = append(ids, r.MemoryID)
		}
		return ids, trace.total.Load()
	}
	cold, before := search()
	warm, after := search()
	if len(cold) != 2 || !slices.Contains(cold, kw.String()) || !slices.Contains(cold, sem.String()) || !slices.Equal(cold, warm) {
		t.Fatalf("keyword and semantic candidates changed: cold %v warm %v", cold, warm)
	}
	if calls.Load() != 1 || provider.Hits.Load() != 1 || provider.Misses.Load() != 1 {
		t.Fatalf("provider calls=%d hits=%d misses=%d", calls.Load(), provider.Hits.Load(), provider.Misses.Load())
	}
	t.Logf("cold %d SQL, cached embedding %d SQL", before, after)
	if before-after != 3 {
		t.Fatal("cached embedding should save one BEGIN, scope setup and COMMIT")
	}
}
