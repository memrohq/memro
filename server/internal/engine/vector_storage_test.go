// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//go:build vector_storage

package engine

import (
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/pgvector/pgvector-go"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Compare fresh storage layouts using the same memories, vectors and queries.
// This is an opt-in PostgreSQL microbenchmark, separate from end-to-end recall.
func TestVectorStorage(t *testing.T) {
	if testing.Short() || os.Getenv("MEMRO_VECTOR_BENCH") != "1" {
		t.Skip("requires MEMRO_VECTOR_BENCH=1 and a non-short run")
	}
	dims := 512
	if raw := os.Getenv("MEMRO_VECTOR_DIMS"); raw != "" {
		switch raw {
		case "384", "512", "1024", "1536":
			dims, _ = strconv.Atoi(raw)
		default:
			t.Fatalf("unsupported MEMRO_VECTOR_DIMS %q", raw)
		}
	}
	ctx := t.Context()
	tx, err := testdb.Pool(t).Begin(ctx)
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
	sizes := []int{1000, 100000}
	owners := make([]uuid.UUID, len(sizes))
	for i, size := range sizes {
		id := uuid.New()
		owners[i] = id
		exec("INSERT INTO tenants(id,name) VALUES($1,'storage')", id)
		exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", id, id.String())
		exec(`INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility)
 SELECT gen_random_uuid(),$1,$2,i::text,'semantic','private' FROM generate_series(1,$3::int) i`, id, id.String(), size)
	}
	exec("ANALYZE memories")
	role := "storage_reader_" + uuid.NewString()[:8]
	exec("CREATE ROLE " + role + " NOLOGIN; GRANT USAGE ON SCHEMA public TO " + role + "; GRANT SELECT ON memories,memory_embeddings TO " + role)
	type hit struct {
		ID       uuid.UUID
		Trusted  bool
		Distance float64
	}
	const samples = 20
	baseline := make([][]hit, len(sizes)*samples)
	layouts := []string{"default", "3000"}
	if os.Getenv("MEMRO_VECTOR_WIDE") == "1" {
		layouts = append(layouts, "7000")
	}
	if os.Getenv("MEMRO_VECTOR_REVERSE") == "1" {
		slices.Reverse(layouts)
	}
	for arm, layout := range layouts {
		// TRUNCATE allocates fresh storage for this arm. Rolling back restores
		// the original relation, including any rows other tests left behind.
		exec("SAVEPOINT layout")
		exec("TRUNCATE memory_embeddings")
		exec("DROP INDEX IF EXISTS memory_embeddings_cosine_" + strconv.Itoa(dims))
		if layout == "default" {
			exec("ALTER TABLE memory_embeddings RESET (toast_tuple_target)")
		} else {
			exec("ALTER TABLE memory_embeddings SET (toast_tuple_target=" + layout + ")")
		}
		exec("SELECT setseed(0.31)")
		start := time.Now()
		for i, id := range owners {
			exec(`INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT m.id,$1,$2,'fixture',$4,ARRAY(SELECT (random()-0.5)::real FROM generate_series(1,$4::int) WHERE m.id IS NOT NULL)::vector
 FROM (SELECT id FROM memories WHERE tenant_id=$1 AND agent_id=$2 ORDER BY id LIMIT $3) m`, id, id.String(), sizes[i], dims)
		}
		seed := time.Since(start)
		exec("ANALYZE memory_embeddings")
		var heap, total, toast int64
		err := tx.QueryRow(ctx, `SELECT pg_relation_size(oid),pg_total_relation_size(oid),pg_total_relation_size(reltoastrelid)
 FROM pg_class WHERE oid='memory_embeddings'::regclass`).Scan(&heap, &total, &toast)
		if err != nil {
			t.Fatal(err)
		}
		exec("SET LOCAL ROLE " + role)
		var rls bool
		if err := tx.QueryRow(ctx, "SELECT row_security_active('memories') AND row_security_active('memory_embeddings')").Scan(&rls); err != nil {
			t.Fatal(err)
		}
		if !rls && os.Getenv("MEMRO_REQUIRE_RLS") == "true" {
			t.Fatal("RLS required on both tables")
		}
		t.Logf("dims=%d layout=%s rls=%t seed=%v heap=%d toast=%d total=%d", dims, layout, rls, seed, heap, toast, total)
		for i, id := range owners {
			exec("SELECT set_config('memro.agent_id',$1,true),set_config('memro.tenant_id',$1,true),set_config('memro.team_id','',true)", id.String())
			q := domain.SearchQuery{AgentID: id.String(), ProjectID: "board"}
			rng := rand.New(rand.NewPCG(11, 19))
			// Measure a read that needs model metadata but no embedding values.
			// Wider rows can make these scans more expensive.
			var metadata []time.Duration
			for j := -1; j < samples; j++ {
				var count int
				start := time.Now()
				err := tx.QueryRow(ctx, `SELECT count(*) FROM memory_embeddings
                    WHERE tenant_id=$1 AND agent_id=$2 AND model='fixture' AND dims=$3`, id, id.String(), dims).Scan(&count)
				took := time.Since(start)
				if err != nil || count != sizes[i] {
					t.Fatalf("metadata rows=%d: %v", count, err)
				}
				if j >= 0 {
					metadata = append(metadata, took)
				}
			}
			slices.Sort(metadata)
			t.Logf("metadata dims=%d layout=%s size=%d p50=%v p95=%v", dims, layout, sizes[i], metadata[samples/2-1], metadata[samples*95/100-1])
			var elapsed []time.Duration
			for j := -1; j < samples; j++ {
				vec := make([]float32, dims)
				for k := range vec {
					vec[k] = rng.Float32() - 0.5
				}
				args := []any{q.AgentID, id, pgvector.NewVector(vec), len(vec), 50, "fixture"}
				// Mirror the exact semanticIDs query, including its visibility filters.
				sql := `SELECT m.id,COALESCE(m.author_type IN ('user','verifier'),false),e.embedding <=> $3
 FROM memory_embeddings e JOIN memories m ON m.id=e.memory_id WHERE ` + ownerClause(q, &args) +
					` AND e.dims=$4 AND e.model=$6` + searchableFilter + queryFilter(q, &args) + candidateUpdatesFilter(q, &args, true) +
					` ORDER BY e.embedding <=> $3 LIMIT $5`
				start := time.Now()
				rows, err := tx.Query(ctx, sql, args...)
				if err != nil {
					t.Fatal(err)
				}
				hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[hit])
				took := time.Since(start)
				if err != nil || len(hits) != 50 {
					t.Fatalf("got %d candidates: %v", len(hits), err)
				}
				if j < 0 {
					continue
				}
				pos := i*samples + j
				if arm == 0 {
					baseline[pos] = hits
				} else if !slices.Equal(baseline[pos], hits) {
					t.Fatalf("size=%d sample=%d: ranked candidates differ", sizes[i], j)
				}
				elapsed = append(elapsed, took)
			}
			slices.Sort(elapsed)
			t.Logf("dims=%d layout=%s size=%d p50=%v p95=%v", dims, layout, sizes[i], elapsed[samples/2-1], elapsed[samples*95/100-1])
		}
		exec("ROLLBACK TO layout; RELEASE layout")
	}
}
