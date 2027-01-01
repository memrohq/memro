// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/testdb"
)

const vectorIndexDDL = `CREATE INDEX memory_embeddings_cosine_512 ON memory_embeddings USING hnsw
 ((embedding::vector(512)) vector_cosine_ops) WHERE dims = 512 AND vector_dims(embedding) = 512`

func TestFilteredVectorSearch(t *testing.T) {
	ctx := t.Context()
	pool := testdb.Pool(t)
	var version string
	var installed bool
	if err := pool.QueryRow(ctx, `SELECT extversion,to_regclass('memory_embeddings_cosine_512') IS NOT NULL FROM pg_extension WHERE extname='vector'`).Scan(&version, &installed); err != nil {
		t.Fatal(err)
	}
	t.Log("pgvector", version)
	// Every distractor is closer than the target tenant's eligible rows.
	big, small := uuid.New(), uuid.New()
	for _, id := range []uuid.UUID{big, small} {
		if _, err := pool.Exec(ctx, "INSERT INTO tenants(id,name) VALUES($1,'filtered search')", id); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, "INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", id.String(), id); err != nil {
			t.Fatal(err)
		}
	}
	insert := func(tenant uuid.UUID, project, model string, count int, offset float64) {
		t.Helper()
		_, err := pool.Exec(ctx, `WITH added AS (
 INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility,project_id)
 SELECT gen_random_uuid(),$1,$2,i::text,'semantic','private',$3 FROM generate_series(1,$4::int) i
 RETURNING id,content)
 INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,$1,$2,$5,512,(ARRAY[1::real,($6::real+content::real/10000)] || array_fill(0::real,ARRAY[510]))::vector FROM added`, tenant, tenant.String(), project, count, model, offset)
		if err != nil {
			t.Fatal(err)
		}
	}
	insert(big, "wanted", "fixture", 3000, 0)
	insert(small, "other", "fixture", 150, 0)
	insert(small, "wanted", "other-model", 70, 0)
	insert(small, "wanted", "fixture", 15, 1)
	if _, err := pool.Exec(ctx, "ANALYZE memory_embeddings; ANALYZE memories"); err != nil {
		t.Fatal(err)
	}
	e := New(pool, embed.New("openai", "fixture", "fake", "", "", 8), nil)
	vec := make([]float32, 512)
	vec[0] = 1
	q := domain.SearchQuery{AgentID: small.String(), ProjectID: "wanted"}
	ctx = db.WithRLSScope(ctx, small, q.AgentID, nil)
	const k = 10
	ids, _, err := e.semanticIDs(ctx, q, small, vec, k, make(map[uuid.UUID]bool))
	if err != nil || len(ids) != k {
		t.Fatalf("small tenant got %d of %d: %v", len(ids), k, err)
	}
	var previous int
	for _, id := range ids {
		var n int
		err := pool.QueryRow(ctx, `SELECT m.content::int FROM memories m JOIN memory_embeddings e ON e.memory_id=m.id
 WHERE m.id=$1 AND m.tenant_id=$2 AND m.agent_id=$3 AND m.project_id='wanted' AND e.model='fixture'`, id, small, small.String()).Scan(&n)
		if err != nil || n <= previous {
			t.Fatalf("wrong scope or order: %v %d after %d", err, n, previous)
		}
		previous = n
	}
	if ids, _, err := e.semanticIDs(ctx, q, small, vec, 20, make(map[uuid.UUID]bool)); err != nil || len(ids) != 15 {
		t.Fatalf("expected all 15 eligible rows, got %d: %v", len(ids), err)
	}
	if !e.iterativeScans(ctx) {
		return
	}
	if !installed {
		if _, err := pool.Exec(ctx, vectorIndexDDL); err != nil {
			t.Fatal(err)
		}
		defer pool.Exec(ctx, "DROP INDEX memory_embeddings_cosine_512")
	}
	if e.useHNSW(ctx, q, small, len(vec)) {
		t.Fatal("approximate search should be opt-in")
	}
	e.SetHNSWMinDocuments(100)
	if e.useHNSW(ctx, q, small, len(vec)) {
		t.Fatal("small project should remain exact")
	}
	if !e.useHNSW(ctx, domain.SearchQuery{AgentID: small.String()}, small, len(vec)) {
		t.Fatal("unfiltered owner should cross threshold")
	}
	if e.useHNSW(ctx, q, big, len(vec)) {
		t.Fatal("other tenants cannot contribute to account size")
	}
	e.SetHNSWMinDocuments(1)
	if !e.useHNSW(ctx, q, small, len(vec)) {
		t.Fatal("opt-in scope should qualify")
	}
	for _, query := range []domain.SearchQuery{
		{AgentID: small.String(), Team: &domain.TeamScope{ID: big}},
		{AgentID: small.String(), MemoryType: "semantic"},
		{AgentID: small.String(), FactStatus: "confirmed"},
		{AgentID: small.String(), ValidAt: new(time.Time)},
	} {
		if e.useHNSW(ctx, query, small, len(vec)) {
			t.Errorf("filtered query should remain exact: %+v", query)
		}
	}
	if e.useHNSW(ctx, q, small, 3072) {
		t.Fatal("unsupported dimensions must stay exact")
	}
	if ids, positive, err := e.semanticIDs(ctx, q, small, vec, 20, make(map[uuid.UUID]bool)); err != nil || len(ids) != 15 || !positive {
		t.Fatalf("filtered index fallback got %d, positive=%v: %v", len(ids), positive, err)
	}
	if _, err = pool.Exec(ctx, `CREATE INDEX memro_test_half_512 ON memory_embeddings USING hnsw
 ((embedding::halfvec(512)) halfvec_cosine_ops) WHERE dims=512 AND vector_dims(embedding)=512`); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(ctx, "DROP INDEX memro_test_half_512")
	e.SetHNSWHalfvec(true)
	if ids, ok, err := e.semanticIDs(ctx, q, small, vec, 20, make(map[uuid.UUID]bool)); err != nil || len(ids) != 15 || !ok {
		t.Fatalf("halfvec short page, want exactly the 15 eligible rows: %d %v", len(ids), err)
	}
	for _, x := range []float32{1, 70000, 1e-10} {
		vec[0] = x
		ids, _, err := e.semanticIDs(ctx, q, small, vec, k, make(map[uuid.UUID]bool))
		if err != nil || len(ids) != k {
			t.Fatalf("halfvec search %v: %v", x, err)
		}
		// All 15 values are nearly identical in half precision. Full precision
		// reranking must recover the correct order and respect model and scope.
		for i, id := range ids {
			var n int
			err := pool.QueryRow(ctx, `SELECT m.content::int FROM memories m JOIN memory_embeddings e ON e.memory_id=m.id
 WHERE m.id=$1 AND m.tenant_id=$2 AND m.agent_id=$3 AND m.project_id='wanted' AND e.model='fixture'`, id, small, small.String()).Scan(&n)
			if err != nil || n != i+1 {
				t.Fatalf("query %g rank %d got %d: %v", x, i+1, n, err)
			}
		}
	}
	vec[0] = 1
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SET LOCAL hnsw.iterative_scan = relaxed_order"); err != nil {
		t.Fatal(err)
	}
	q.AgentID = big.String()
	for _, index := range []string{"", "memory_embeddings_cosine_512", "memro_test_half_512"} {
		sql, args := vectorCandidateQuery(q, big, vec, "fixture", k, index != "", index == "memro_test_half_512")
		rows, err := tx.Query(ctx, "EXPLAIN (ANALYZE,BUFFERS) "+sql, args...)
		if err != nil {
			t.Fatal(err)
		}
		plan, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		text := strings.Join(plan, "\n")
		t.Logf("index=%s\n%s", index, text)
		if index == "" && (strings.Contains(text, "memory_embeddings_cosine_512") || strings.Contains(text, "memro_test_half_512")) {
			t.Error("exact recall must not use the approximate index")
		}
		if index != "" && !strings.Contains(text, index) {
			t.Error("expected HNSW index scan")
		}
	}
}
