// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/store"
)

func TestBypassAuditWindow(t *testing.T) {
	pool, _, _, _ := revisionFixture(t)
	ctx := t.Context()
	actor := "system:" + uuid.NewString()
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), "DELETE FROM audit_log WHERE agent_id=$1", actor) })
	run := func(reason, sql string) error {
		_, err := db.NewRLSPool(pool).Exec(db.WithRLSBypass(ctx, actor, reason), sql)
		return err
	}
	if err := run("quota", "SELECT 1/0"); err == nil {
		t.Fatal("expected rollback")
	}
	count := func(want int) {
		t.Helper()
		var n int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM audit_log WHERE agent_id=$1 AND action='rls.bypass'", actor).Scan(&n); err != nil || n != want {
			t.Fatalf("got %d audit rows, want %d: %v", n, want, err)
		}
	}
	count(0)
	start := time.Now().Unix() / 300
	errs := make(chan error, 10)
	for range 10 {
		go func() { errs <- run("quota", "SELECT 1") }()
	}
	for range 10 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	// The real clock can cross a bucket boundary during the concurrent calls.
	if time.Now().Unix()/300 != start {
		return
	}
	count(1)
	if err := run("backfill", "SELECT 1"); err != nil {
		t.Fatal(err)
	}
	count(2)
}

func TestRuntimeRLSRole(t *testing.T) {
	pool, _, _, _ := revisionFixture(t)
	ctx := t.Context()
	if err := db.CheckRuntimeRLS(ctx, pool); err == nil {
		t.Fatal("accepted bootstrap role")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	role := "runtime_" + uuid.NewString()[:8]
	if _, err = tx.Exec(ctx, "CREATE ROLE "+role+" NOLOGIN NOSUPERUSER NOBYPASSRLS"); err != nil {
		t.Skipf("need CREATEROLE for runtime fixture: %v", err)
	}
	if _, err = tx.Exec(ctx, "SET LOCAL ROLE "+role); err != nil {
		t.Fatal(err)
	}
	if err = db.CheckRuntimeRLS(ctx, tx); err != nil {
		t.Fatal(err)
	}
}

func restrictedPool(t *testing.T, admin *pgxpool.Pool) *pgxpool.Pool {
	t.Helper()
	ctx := t.Context()
	role := "reader_" + uuid.NewString()[:8]
	if _, err := admin.Exec(ctx, "CREATE ROLE "+role+" NOLOGIN NOSUPERUSER NOBYPASSRLS"); err != nil {
		t.Skipf("need CREATEROLE: %v", err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP OWNED BY "+role+"; DROP ROLE "+role); err != nil {
			t.Error(err)
		}
	})
	if _, err := admin.Exec(ctx, "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "+role+"; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "+role); err != nil {
		t.Fatal(err)
	}
	cfg := admin.Config()
	cfg.MaxConns = 1
	cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error { _, err := c.Exec(ctx, "SET ROLE "+role); return err }
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestRLSPooledScopeReset(t *testing.T) {
	admin, tenant, a, b := revisionFixture(t)
	ctx := t.Context()
	pool := restrictedPool(t, admin)
	for _, id := range []string{a, b} {
		if _, err := admin.Exec(ctx, insertMemories, tenant, id, 1); err != nil {
			t.Fatal(err)
		}
	}
	scoped := db.NewRLSPool(pool)
	var first int
	for _, id := range []string{a, "", b, "", a} {
		request := ctx
		if id != "" {
			request = db.WithRLSScope(ctx, tenant, id, nil)
		}
		var pid int
		var seen string
		if err := scoped.QueryRow(request, "SELECT pg_backend_pid(),coalesce(string_agg(agent_id,','),'') FROM memories").Scan(&pid, &seen); err != nil {
			t.Fatal(err)
		}
		if first == 0 {
			first = pid
		}
		if pid != first || seen != id {
			t.Fatalf("connection %d, owner %q, want connection %d, owner %q", pid, seen, first, id)
		}
	}
}

func TestRLSBatchInsertAtomicity(t *testing.T) {
	admin, tenant, a, _ := revisionFixture(t)
	st := store.New(restrictedPool(t, admin))
	ctx := t.Context()
	now := time.Now()
	batch := make([]*domain.Memory, 501)
	for i := range batch {
		batch[i] = &domain.Memory{ID: uuid.New(), TenantID: tenant, AgentID: a, Content: "batch memory", MemoryType: domain.Semantic, Visibility: "private", CreatedAt: now, DocumentDate: now, LastAccessedAt: now, Confidence: 1}
	}
	// The second statement must fail and roll back all 500 earlier rows.
	batch[500].ID = batch[0].ID
	if err := st.InsertMemories(ctx, batch); err == nil {
		t.Fatal("duplicate id accepted")
	}
	check := func(want int) {
		t.Helper()
		var n int
		if err := admin.QueryRow(ctx, "SELECT count(*) FROM memories WHERE tenant_id=$1 AND agent_id=$2", tenant, a).Scan(&n); err != nil || n != want {
			t.Fatalf("stored %d of %d expected rows: %v", n, want, err)
		}
	}
	check(0)
	batch[500].ID = uuid.New()
	if err := st.InsertMemories(ctx, batch); err != nil {
		t.Fatal(err)
	}
	check(len(batch))
}
