// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//go:build rls_read

package engine

import (
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/pgvector/pgvector-go"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Run on a disposable pgvector database. Each policy sees the same rows and
// query vectors, with a restricted reader and both RLS policies active.
func TestEmbeddingReadPlans(t *testing.T) {
	if testing.Short() || os.Getenv("MEMRO_RLS_BENCH") != "1" {
		t.Skip("requires MEMRO_RLS_BENCH=1 and a non-short run")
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
	dims := 1536
	candidate := "embedding_read_candidate"
	if os.Getenv("MEMRO_BENCH_SCOPE_ONCE") == "1" {
		candidate = "embedding_scope_once"
		dims = 384
	}
	t.Logf("policy=%s dimensions=%d", candidate, dims)
	const samples = 20
	exec("DROP INDEX IF EXISTS memory_embeddings_cosine_1536")
	exec("SELECT setseed(0.31)")
	small, large, team := uuid.New(), uuid.New(), uuid.New()
	shared := os.Getenv("MEMRO_BENCH_TEAM") == "1"
	for i, id := range []uuid.UUID{small, large} {
		exec("INSERT INTO tenants(id,name) VALUES($1,'scale')", id)
		exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", id, id.String())
		var teamID *uuid.UUID
		if shared && id == large {
			teamID = &team
		}
		exec(`WITH added AS (
    INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility,team_id,project_id)
    SELECT gen_random_uuid(),$1,$2,i::text,'semantic','private',$4,CASE WHEN i>1000 THEN 'board' END
    FROM generate_series(1,$3::int) i RETURNING id)
    INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
    SELECT id,$1,$2,'fixture',$5,ARRAY(SELECT (random()-0.5)::real FROM generate_series(1,$5::int)
       WHERE added.id IS NOT NULL)::vector FROM added`, id, id.String(), []int{1000, 100000}[i], teamID, dims)
	}
	exec("ANALYZE memories; ANALYZE memory_embeddings")
	role := "bench_reader_" + uuid.NewString()[:8]
	exec("CREATE ROLE " + role + " NOLOGIN; GRANT SELECT ON memories,memory_embeddings TO " + role)
	type hit struct {
		ID       uuid.UUID
		Trusted  bool
		Distance float64
	}
	type scenario struct {
		name    string
		owner   uuid.UUID
		project string
		group   *domain.TeamScope
	}
	cases := []scenario{{"small", small, "board", nil}, {"selective", large, "other", nil}, {"large", large, "board", nil}}
	if shared {
		cases = append(cases, scenario{"team", small, "board", &domain.TeamScope{ID: team, Mode: "all"}})
	}
	baseline := make([][]hit, len(cases)*samples)
	var pointID uuid.UUID
	if err := tx.QueryRow(ctx, "SELECT id FROM memories WHERE tenant_id=$1 LIMIT 1", large).Scan(&pointID); err != nil {
		t.Fatal(err)
	}
	policies := []string{"installed", candidate}
	if os.Getenv("MEMRO_BENCH_REVERSE") == "1" {
		slices.Reverse(policies)
	}
	for arm, file := range policies {
		exec("SAVEPOINT arm")
		if file == candidate {
			patch, err := os.ReadFile("../testdb/testdata/" + file + ".sql")
			if err != nil {
				t.Fatal(err)
			}
			exec(string(patch))
		}
		exec("SET LOCAL ROLE " + role)
		var active bool
		if err := tx.QueryRow(ctx, "SELECT row_security_active('memories') AND row_security_active('memory_embeddings')").Scan(&active); err != nil || !active {
			t.Fatalf("RLS active=%t: %v", active, err)
		}
		for i, c := range cases {
			teamSetting := ""
			if c.group != nil {
				teamSetting = c.group.ID.String()
			}
			exec("SELECT set_config('memro.agent_id',$1,true),set_config('memro.tenant_id',$1,true),set_config('memro.team_id',$2,true)", c.owner.String(), teamSetting)
			if c.group != nil {
				var point []time.Duration
				for j := -1; j < samples; j++ {
					var model string
					start := time.Now()
					err := tx.QueryRow(ctx, "SELECT model FROM memory_embeddings WHERE memory_id=$1", pointID).Scan(&model)
					if err != nil || model != "fixture" {
						t.Fatalf("point read got %q: %v", model, err)
					}
					if j >= 0 {
						point = append(point, time.Since(start))
					}
				}
				slices.Sort(point)
				t.Logf("%s team point p50=%v p95=%v", file, point[samples/2-1], point[samples*95/100-1])
			}
			q := domain.SearchQuery{AgentID: c.owner.String(), ProjectID: c.project, Team: c.group}
			rng := rand.New(rand.NewPCG(11, 19))
			var elapsed []time.Duration
			for j := -1; j < samples; j++ {
				vec := make([]float32, dims)
				for k := range vec {
					vec[k] = rng.Float32() - 0.5
				}
				args := []any{q.AgentID, c.owner, pgvector.NewVector(vec), dims, 50, "fixture"}
				// Keep one policy's prepared plan history out of the other arm.
				sql := "/* " + file + " */ " + `SELECT m.id,COALESCE(m.author_type IN ('user','verifier'),false),e.embedding <=> $3
 FROM memory_embeddings e JOIN memories m ON m.id=e.memory_id WHERE ` + ownerClause(q, &args) +
					` AND e.dims=$4 AND e.model=$6` + searchableFilter + queryFilter(q, &args) + candidateUpdatesFilter(q, &args, true) +
					` ORDER BY e.embedding <=> $3 LIMIT $5`
				if j < 0 {
					rows, err := tx.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS) "+sql, args...)
					if err != nil {
						t.Fatal(err)
					}
					plan, err := pgx.CollectRows(rows, pgx.RowTo[string])
					if err != nil {
						t.Fatal(err)
					}
					t.Logf("%s %s\n%s", file, c.name, strings.Join(plan, "\n"))
					continue
				}
				start := time.Now()
				rows, err := tx.Query(ctx, sql, args...)
				if err != nil {
					t.Fatal(err)
				}
				hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[hit])
				elapsed = append(elapsed, time.Since(start))
				if err != nil || len(hits) != 50 {
					t.Fatalf("%s: %d hits: %v", c.name, len(hits), err)
				}
				pos := i*samples + j
				if arm == 0 {
					baseline[pos] = hits
				} else if !slices.Equal(baseline[pos], hits) {
					t.Fatalf("%s query %d: ranked candidates differ", c.name, j)
				}
			}
			slices.Sort(elapsed)
			t.Logf("%s %s p50=%v p95=%v", file, c.name, elapsed[samples/2-1], elapsed[samples*95/100-1])
		}
		exec("ROLLBACK TO arm; RELEASE arm")
	}
}
