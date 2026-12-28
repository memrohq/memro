// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"math/rand/v2"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Run separately with MEMRO_VECTOR_SCALE=1 against the disposable test database.
// Compare the exact top ten with the 50 candidates a limit-10 recall can rerank.
func TestVectorCrossover(t *testing.T) {
	if os.Getenv("MEMRO_VECTOR_SCALE") != "1" {
		t.Skip("opt-in vector experiment")
	}
	ctx := t.Context()
	pool := testdb.Pool(t)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	var ddl string
	if err := tx.QueryRow(ctx, "SELECT pg_get_indexdef('memory_embeddings_cosine_512'::regclass)").Scan(&ddl); err != nil {
		t.Fatal(err)
	}
	exec("DROP INDEX memory_embeddings_cosine_512")
	exec("SELECT setseed(0.31)")
	sizes := []int{1000, 10000, 40000}
	tenants := make([]uuid.UUID, len(sizes))
	for i, size := range sizes {
		id := uuid.New()
		tenants[i] = id
		exec("INSERT INTO tenants(id,name) VALUES($1,'scale')", id)
		exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", id, id.String())
		exec(`WITH added AS (INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility)
 SELECT gen_random_uuid(),$1,$2,i::text,'semantic','private' FROM generate_series(1,$3::int) i RETURNING id)
 INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,$1,$2,'fixture',512,ARRAY(SELECT (random()-0.5)::real FROM generate_series(1,512) WHERE added.id IS NOT NULL)::vector FROM added`, id, id.String(), size)
		t.Log("seeded", size)
	}
	exec("SET LOCAL maintenance_work_mem='256MB'")
	exec("SET LOCAL max_parallel_maintenance_workers=0")
	start := time.Now()
	exec(ddl)
	t.Log("index build", time.Since(start))
	exec("ANALYZE memories; ANALYZE memory_embeddings; SET LOCAL hnsw.iterative_scan=relaxed_order")
	for i, id := range tenants {
		q := domain.SearchQuery{AgentID: id.String()}
		rng := rand.New(rand.NewPCG(11, 19))
		type trial struct {
			times       []time.Duration
			hits, short int
		}
		settings := []string{"exact", "40", "200", "800"}
		trials := make([]trial, len(settings))
		const n = 20
		for sample := -1; sample < n; sample++ {
			vec := make([]float32, 512)
			for j := range vec {
				vec[j] = rng.Float32() - 0.5
			}
			var truth []uuid.UUID
			for j, ef := range settings {
				if j > 0 {
					exec("SET LOCAL hnsw.ef_search=" + ef)
				}
				sql, args := vectorQuery(q, id, vec, "fixture", 50, j > 0)
				start := time.Now()
				rows, err := tx.Query(ctx, sql, args...)
				if err != nil {
					t.Fatal(err)
				}
				ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
				if err != nil {
					t.Fatal(err)
				}
				elapsed := time.Since(start)
				if j == 0 {
					truth = ids[:10]
				}
				if sample < 0 {
					continue
				}
				r := &trials[j]
				r.times = append(r.times, elapsed)
				if len(ids) < 50 {
					r.short++
				}
				for _, v := range truth {
					if slices.Contains(ids, v) {
						r.hits++
					}
				}
			}
		}
		for j, r := range trials {
			slices.Sort(r.times)
			t.Logf("size=%d ef=%s p50=%v p95=%v top10=%d/%d short=%d", sizes[i], settings[j], r.times[n/2-1], r.times[n*95/100-1], r.hits, n*10, r.short)
		}
	}
}
