// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db_test

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/migrations"
)

func revisionFixture(t testing.TB) (*pgxpool.Pool, uuid.UUID, string, string) {
	t.Helper()
	url := os.Getenv("MEMRO_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("MEMRO_TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	pool, err := db.Open(ctx, url, 6, 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(ctx, pool, migrations.FS); err != nil {
		t.Fatal(err)
	}
	tenant := uuid.New()
	a, b := "a-"+tenant.String(), "b-"+tenant.String()
	if _, err := pool.Exec(ctx, "INSERT INTO tenants (id, name) VALUES ($1, 'Revision test')", tenant); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if _, err := pool.Exec(ctx, "DELETE FROM tenants WHERE id = $1", tenant); err != nil {
			t.Error(err)
		}
	})
	if _, err := pool.Exec(ctx, "INSERT INTO agent_identities (id, tenant_id) VALUES ($1,$3),($2,$3)", a, b, tenant); err != nil {
		t.Fatal(err)
	}
	return pool, tenant, a, b
}

const insertMemories = `INSERT INTO memories (id, tenant_id, agent_id, content, memory_type, visibility)
    SELECT gen_random_uuid(), $1, $2, 'memory ' || i, 'semantic', 'private' FROM generate_series(1, $3::int) i`

func TestMemoryRevisionPerStatement(t *testing.T) {
	pool, tenant, a, b := revisionFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)

	// Transaction-local statistics count actual row versions, including
	// repeated updates that checking only the final UUID would miss.
	var total int
	check := func(want int, sql string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
		var updates int
		if err := tx.QueryRow(ctx, `SELECT n_tup_upd FROM pg_stat_xact_user_tables
            WHERE relid = 'agent_identities'::regclass`).Scan(&updates); err != nil {
			t.Fatal(err)
		}
		if updates-total != want {
			t.Fatalf("identity updates = %d, want %d for %s", updates-total, want, sql)
		}
		total = updates
	}
	check(1, insertMemories, tenant, a, 10000)
	check(0, "UPDATE memories SET access_count = 1, last_accessed_at = now() WHERE agent_id = $1", a)
	check(1, "UPDATE memories SET fact_status = 'confirmed' WHERE agent_id = $1", a)
	check(1, "UPDATE memories SET content = 'new', valid_from = now() WHERE agent_id = $1", a)
	check(2, "UPDATE memories SET agent_id = $2 WHERE id IN (SELECT id FROM memories WHERE agent_id = $1 LIMIT 2)", a, b)
	check(1, `INSERT INTO memory_embeddings (memory_id, tenant_id, agent_id, model, dims, embedding)
        SELECT id, tenant_id, agent_id, 'test', 2, '[1,2]' FROM memories WHERE agent_id = $1`, b)
	check(1, "UPDATE memory_embeddings SET model = 'changed' WHERE agent_id = $1", b)
	check(1, "DELETE FROM memory_embeddings WHERE agent_id = $1", b)
	check(2, `INSERT INTO memory_relations (id,tenant_id,source_memory_id,target_memory_id,relation_type,created_by)
        SELECT gen_random_uuid(), tenant_id, id, (SELECT id FROM memories WHERE agent_id = $1 LIMIT 1), 'associated', $2
        FROM memories WHERE agent_id = $2`, a, b)
	check(2, `UPDATE memory_relations SET target_memory_id =
        (SELECT id FROM memories WHERE agent_id = $2 AND id <> source_memory_id LIMIT 1) WHERE tenant_id = $1`, tenant, b)
	check(1, "DELETE FROM memory_relations WHERE tenant_id = $1", tenant)
	check(2, "DELETE FROM memories WHERE tenant_id = $1", tenant)
	check(0, "DELETE FROM memories WHERE tenant_id = $1", tenant)
}

func TestMemoryRLSScopesReads(t *testing.T) {
	pool, tenant, a, b := revisionFixture(t)
	ctx := t.Context()
	role := "memro_rls_test_" + uuid.NewString()[:8]
	if _, err := pool.Exec(ctx, `CREATE ROLE `+role+` NOLOGIN`); err != nil {
		t.Skipf("database user cannot create an isolated RLS test role: %v", err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(context.Background(), `DROP OWNED BY `+role); err != nil {
			t.Error(err)
		}
		if _, err := pool.Exec(context.Background(), `DROP ROLE `+role); err != nil {
			t.Error(err)
		}
	})
	if _, err := pool.Exec(ctx, `GRANT SELECT ON memories, memory_embeddings TO `+role); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertMemories, tenant, a, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertMemories, tenant, b, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO memory_embeddings (memory_id, tenant_id, agent_id, model, dims, embedding)
		SELECT id, tenant_id, agent_id, 'rls-test', 2, '[1,2]' FROM memories WHERE tenant_id=$1`, tenant); err != nil {
		t.Fatal(err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SET LOCAL ROLE `+role); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM memories`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("unscoped memory read returned %d rows, want 0", n)
	}
	if _, err := tx.Exec(ctx, `SELECT set_config('memro.tenant_id',$1,true), set_config('memro.agent_id',$2,true)`, tenant.String(), a); err != nil {
		t.Fatal(err)
	}
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM memories`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("owner-scoped memory read returned %d rows, want 1", n)
	}
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM memory_embeddings`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("owner-scoped embedding read returned %d rows, want 1", n)
	}
}

func TestRLSWithinReusesOnlyMatchingScope(t *testing.T) {
	pool, tenant, a, b := revisionFixture(t)
	rls := db.NewRLSPool(pool)
	team := uuid.New()
	ctx := db.WithRLSScope(t.Context(), tenant, a, &team)
	stop := errors.New("roll back test write")
	err := rls.Within(ctx, func(txCtx context.Context) error {
		var first, second int64
		var agent, teamSetting string
		if err := rls.QueryRow(txCtx, `SELECT txid_current(), current_setting('memro.agent_id'),
			current_setting('memro.team_id')`).Scan(&first, &agent, &teamSetting); err != nil {
			return err
		}
		if agent != a || teamSetting != team.String() {
			t.Fatalf("unexpected scope %s/%s", agent, teamSetting)
		}
		// Rebuilding an equivalent scope (as graph expansion does) is safe.
		sameTeam := team
		same := db.WithRLSScope(txCtx, tenant, a, &sameTeam)
		if err := rls.Within(same, func(inner context.Context) error {
			return rls.QueryRow(inner, "SELECT txid_current()").Scan(&second)
		}); err != nil {
			return err
		}
		if first != second {
			t.Fatalf("nested operation changed transaction: %d -> %d", first, second)
		}
		for _, changed := range []context.Context{
			db.WithRLSScope(txCtx, tenant, b, &team),
			db.WithRLSScope(txCtx, uuid.New(), a, &team),
			db.WithRLSScope(txCtx, tenant, a, nil),
			db.WithRLSBypass(txCtx, "system:test", "scope change"),
		} {
			if _, err := rls.Exec(changed, "SELECT 1"); err == nil {
				t.Fatal("query accepted a different scope inside Within")
			}
		}
		if _, err := rls.Exec(txCtx, insertMemories, tenant, a, 1); err != nil {
			return err
		}
		return stop
	})
	if !errors.Is(err, stop) {
		t.Fatalf("Within returned %v, want callback error", err)
	}
	var count int
	if err := rls.QueryRow(ctx, "SELECT count(*) FROM memories WHERE tenant_id=$1", tenant).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("callback error committed %d memories", count)
	}
}

const writers = 4
const writesPerWorker = 50

// Start with dedicated connections so pool scheduling cannot serialize the writers.
func concurrentWrites(ctx context.Context, pool *pgxpool.Pool, tenant uuid.UUID, a, b string) error {
	start := make(chan struct{})
	results := make(chan error, writers)
	var conns [writers]*pgxpool.Conn
	for i := range conns {
		conn, err := pool.Acquire(ctx)
		if err != nil {
			return err
		}
		defer conn.Release()
		conns[i] = conn
	}
	for i, conn := range conns {
		go func() {
			<-start
			var err error
			for j := 0; j < writesPerWorker && err == nil; j++ {
				if a == b {
					_, err = conn.Exec(ctx, insertMemories, tenant, a, 1)
				} else {
					// Opposite input order in adjacent writers, same two owners.
					first, second := a, b
					if i%2 != 0 {
						first, second = b, a
					}
					_, err = conn.Exec(ctx, `INSERT INTO memories (id, tenant_id, agent_id, content, memory_type, visibility)
                        VALUES (gen_random_uuid(),$1,$2,'first','semantic','private'),
                               (gen_random_uuid(),$1,$3,'second','semantic','private')`, tenant, first, second)
				}
			}
			results <- err
		}()
	}
	close(start)
	var err error
	for range writers {
		err = errors.Join(err, <-results)
	}
	return err
}

func TestMemoryRevisionConcurrentWriters(t *testing.T) {
	pool, tenant, a, b := revisionFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	for _, other := range []string{a, b} {
		if err := concurrentWrites(ctx, pool, tenant, a, other); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM memories WHERE tenant_id = $1", tenant).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if want := 3 * writers * writesPerWorker; count != want {
		t.Fatalf("wrote %d memories, want %d", count, want)
	}
}

// Run with -benchtime=1x -count=7 on separate databases migrated by each revision.
func BenchmarkMemoryWrites(b *testing.B) {
	for _, workload := range []string{"Bulk10000", "SameOwner4x50"} {
		b.Run(workload, func(b *testing.B) {
			pool, tenant, agent, _ := revisionFixture(b)
			ctx := b.Context()
			// Warm the connection pool outside the measured window.
			if err := concurrentWrites(ctx, pool, tenant, agent, agent); err != nil {
				b.Fatal(err)
			}
			for b.Loop() {
				if workload == "Bulk10000" {
					if _, err := pool.Exec(ctx, insertMemories, tenant, agent, 10000); err != nil {
						b.Fatal(err)
					}
				} else if err := concurrentWrites(ctx, pool, tenant, agent, agent); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// Benchmark the application batch path separately from the SQL-only workload.
func BenchmarkStoreBatch10000(b *testing.B) {
	pool, tenant, agent, _ := revisionFixture(b)
	s := store.New(pool)
	now := time.Now().UTC()
	batch := make([]*domain.Memory, 10000)
	for i := range batch {
		batch[i] = &domain.Memory{AgentID: agent, TenantID: tenant, Content: "batch memory",
			MemoryType: "semantic", Visibility: "private", CreatedAt: now, DocumentDate: now,
			LastAccessedAt: now, Confidence: 1}
	}
	for b.Loop() {
		b.StopTimer()
		for _, m := range batch {
			m.ID = uuid.New()
		}
		b.StartTimer()
		if err := s.InsertMemories(b.Context(), batch); err != nil {
			b.Fatal(err)
		}
	}
}
