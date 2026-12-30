// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/testdb"
)

type selectionTrace struct{ metadata, total atomic.Int32 }

func (s *selectionTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	s.total.Add(1)
	if strings.Contains(d.SQL, "FROM memories WHERE id = ANY($1)") {
		s.metadata.Add(1)
	}
	return ctx
}
func (*selectionTrace) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestProjectSelectionSharesSessionLookup(t *testing.T) {
	ctx := t.Context()
	db := testdb.Pool(t)
	cfg := db.Config()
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
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	tenant, agent, local := uuid.New(), uuid.NewString(), uuid.New()
	exec("INSERT INTO tenants(id,name) VALUES($1,'selection')", tenant)
	defer db.Exec(ctx, "DELETE FROM tenants WHERE id=$1", tenant)
	exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", agent, tenant)
	exec(`INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility,project_id,session_id) VALUES
 ($1,$2,$3,'Quartz Tuesday','semantic','private','mine',$4),
 (gen_random_uuid(),$2,$3,'Quartz Friday','semantic','private',null,$4),
 (gen_random_uuid(),$2,$3,'Quartz Sunday','semantic','private',null,$5),
 (gen_random_uuid(),$2,$3,'Quartz Wednesday','semantic','private','elsewhere',$6)`, local, tenant, agent, uuid.New(), uuid.New(), uuid.New())
	for _, mmr := range []bool{false, true} {
		e := engine.New(pool, nil, nil)
		trace.metadata.Store(0)
		trace.total.Store(0)
		resp, err := e.Search(ctx, domain.SearchQuery{AgentID: agent, ProjectID: "mine", Mode: "keyword", Query: "Quartz", Limit: 2, PerSession: 1, MMRDiversity: mmr}, tenant)
		if err != nil {
			t.Fatal(err)
		}
		if len(resp.Results) != 2 || resp.Results[0].MemoryID != local.String() || resp.Results[1].Content != "Quartz Sunday" {
			t.Fatalf("mmr=%v unexpected shortlist %+v", mmr, resp.Results)
		}
		t.Logf("mmr=%v queries=%d metadata=%d", mmr, trace.total.Load(), trace.metadata.Load())
		if trace.metadata.Load() != 1 {
			t.Errorf("expected one shared metadata query")
		}
	}
}
