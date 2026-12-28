// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"context"
	"fmt"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Evolve must be safe to run repeatedly: episodes are consolidated once, and
// a conflict between two facts is linked once.
type evolveFixture struct {
	ctx    context.Context
	eng    *engine.Engine
	pool   *pgxpool.Pool
	agent  string
	tenant uuid.UUID
	insert func(content, memType string, at time.Time, project ...string)
	count  func(query string) int
}

// newEvolveFixture gives a fresh agent in a fresh tenant on the test database.
func newEvolveFixture(t testing.TB) evolveFixture {
	t.Helper()
	pool := testdb.Pool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	tenantID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1, 'Evolve Test Tenant', NOW(), NOW())`, tenantID); err != nil {
		t.Fatalf("insert tenant: %v", err)
	}
	t.Cleanup(func() { pool.Exec(context.Background(), `DELETE FROM tenants WHERE id = $1`, tenantID) })
	agentID := "evolve-agent-" + uuid.NewString()[:8]
	if _, err := pool.Exec(ctx, `INSERT INTO agent_identities (id, tenant_id, created_at) VALUES ($1, $2, NOW())`, agentID, tenantID); err != nil {
		t.Fatalf("insert agent: %v", err)
	}
	return evolveFixture{
		ctx: ctx, eng: engine.New(pool, nil, dummyIndexer{}), pool: pool, agent: agentID, tenant: tenantID,
		insert: func(content, memType string, at time.Time, project ...string) {
			t.Helper()
			var p *string
			if len(project) > 0 {
				p = &project[0]
			}
			if _, err := pool.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility, created_at, document_date, entity_tags, confidence, last_accessed_at, project_id)
				VALUES ($1, $2, $3, $4, $5, 'private', $6, $6, '{}', 1.0, NOW(), $7)`, uuid.New(), agentID, tenantID, content, memType, at, p); err != nil {
				t.Fatalf("insert memory: %v", err)
			}
		},
		count: func(query string) int {
			t.Helper()
			var n int
			if err := pool.QueryRow(ctx, query, agentID, tenantID).Scan(&n); err != nil {
				t.Fatalf("count: %v", err)
			}
			return n
		},
	}
}

func TestEvolveIsIdempotent(t *testing.T) {
	f := newEvolveFixture(t)
	ctx, eng, pool, agentID, tenantID, insert, count := f.ctx, f.eng, f.pool, f.agent, f.tenant, f.insert, f.count
	summaries := `SELECT count(*) FROM memories WHERE agent_id = $1 AND tenant_id = $2 AND content LIKE 'Consolidated Summary:%'`
	updates := `SELECT count(*) FROM memory_relations r JOIN memories m ON m.id = r.source_memory_id
		WHERE m.agent_id = $1 AND m.tenant_id = $2 AND r.relation_type = 'updates'`

	now := time.Now()
	for i, c := range []string{"Deployed the billing service", "Rolled back the billing deploy", "Fixed the billing migration"} {
		insert(c, "episodic", now.Add(time.Duration(i-10)*time.Minute))
	}
	insert("The billing contact is Marco", "semantic", now.Add(-48*time.Hour))
	insert("The billing contact is Ana", "semantic", now.Add(-time.Hour))

	for run := 1; run <= 3; run++ {
		if _, err := eng.Evolve(ctx, agentID, tenantID); err != nil {
			t.Fatalf("evolve run %d: %v", run, err)
		}
		if n := count(summaries); n != 1 {
			t.Fatalf("after run %d: %d consolidated summaries, want 1 (re-runs must not re-summarise)", run, n)
		}
		if n := count(updates); n != 1 {
			t.Fatalf("after run %d: %d updates edges, want 1", run, n)
		}
	}

	// New episodes get their own summary, without the ones already consolidated.
	for i, c := range []string{"Paired on the search ranking", "Shipped the ranking fix", "Wrote the ranking benchmark"} {
		insert(c, "episodic", now.Add(time.Duration(i-3)*time.Minute))
	}
	if _, err := eng.Evolve(ctx, agentID, tenantID); err != nil {
		t.Fatalf("evolve with new episodes: %v", err)
	}
	if n := count(summaries); n != 2 {
		t.Fatalf("%d consolidated summaries, want 2", n)
	}
	var latest string
	if err := pool.QueryRow(ctx, `SELECT content FROM memories WHERE agent_id = $1 AND tenant_id = $2
		AND content LIKE 'Consolidated Summary:%' ORDER BY created_at DESC LIMIT 1`, agentID, tenantID).Scan(&latest); err != nil {
		t.Fatalf("latest summary: %v", err)
	}
	if want := "Consolidated Summary: Paired on the search ranking; Shipped the ranking fix; Wrote the ranking benchmark"; latest != want {
		t.Fatalf("second summary = %q, want only the new episodes: %q", latest, want)
	}
}

// Two projects' episodes are consolidated separately, each summary keeps its
// project, and two projects' facts never update each other (ADR 0044).
func TestEvolveKeepsProjectsApart(t *testing.T) {
	f := newEvolveFixture(t)
	now := time.Now()
	for i, c := range []string{"Deployed RunTheory", "Rolled back RunTheory", "Fixed RunTheory's migration"} {
		f.insert(c, "episodic", now.Add(time.Duration(i-10)*time.Minute), "runtheory")
	}
	for i, c := range []string{"Deployed BainUP", "Rolled back BainUP", "Fixed BainUP's migration"} {
		f.insert(c, "episodic", now.Add(time.Duration(i-9)*time.Minute), "bainup")
	}
	f.insert("The billing contact is Marco", "semantic", now.Add(-48*time.Hour), "runtheory")
	f.insert("The billing contact is Ana", "semantic", now.Add(-time.Hour), "bainup")
	if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"runtheory", "bainup"} {
		if n := f.count(`SELECT count(*) FROM memories WHERE agent_id = $1 AND tenant_id = $2
			AND content LIKE 'Consolidated Summary:%' AND project_id = '` + p + `'`); n != 1 {
			t.Fatalf("%s: %d consolidated summaries in the project, want 1", p, n)
		}
	}
	if n := f.count(`SELECT count(*) FROM memories WHERE agent_id = $1 AND tenant_id = $2
		AND content LIKE 'Consolidated Summary:%RunTheory%BainUP%'`); n != 0 {
		t.Fatal("one summary mixed both projects' episodes")
	}
	if n := f.count(`SELECT count(*) FROM memory_relations r JOIN memories m ON m.id = r.source_memory_id
		WHERE m.agent_id = $1 AND m.tenant_id = $2 AND r.relation_type = 'updates'`); n != 0 {
		t.Fatalf("BainUP's billing contact updated RunTheory's (%d edges)", n)
	}
}

func BenchmarkEvolution(b *testing.B) {
	for _, size := range []int{50, 150, 300} {
		b.Run(strconv.Itoa(size), func(b *testing.B) {
			f := newEvolveFixture(b)
			for i := range size {
				// Distinct services in a single project, plus ten corrected owners.
				f.insert(fmt.Sprintf("Service example%c%c owner is Alice", 'a'+i/26, 'a'+i%26), "semantic", time.Now().Add(-time.Duration(i+1)*time.Hour))
			}
			for i := range 10 {
				f.insert(fmt.Sprintf("Service examplea%c owner is Bob", 'a'+i), "semantic", time.Now().Add(-time.Duration(i+1)*time.Minute))
			}
			for range 2 {
				if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
					b.Fatal(err)
				}
			}
			for b.Loop() {
				b.StopTimer()
				if _, err := f.pool.Exec(f.ctx, `UPDATE memories SET content=content WHERE agent_id=$1 AND content LIKE '%Bob'`, f.agent); err != nil {
					b.Fatal(err)
				}
				b.StartTimer()
				result, err := f.eng.Evolve(f.ctx, f.agent, f.tenant)
				if err != nil {
					b.Fatal(err)
				}
				if len(result.PatternsIdentified) != 10 {
					b.Fatalf("got %d conflicts", len(result.PatternsIdentified))
				}
			}
		})
	}
}

func TestEvolveSkipsBusyUpkeepGeneration(t *testing.T) {
	f := newEvolveFixture(t)
	f.insert("The library has a courtyard", "semantic", time.Now())
	f.insert("Oranges grow in Florida", "semantic", time.Now())
	const pending = "SELECT count(*) FROM memory_upkeep WHERE agent_id=$1 AND tenant_id=$2"
	if n := f.count(pending); n != 2 {
		t.Fatalf("queued %d jobs, want 2", n)
	}

	// Hold a replacement generation open as the embedding trigger does.
	writer, err := f.pool.Begin(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback(f.ctx)
	var generation uuid.UUID
	err = writer.QueryRow(f.ctx, `UPDATE memory_upkeep SET generation=gen_random_uuid()
		WHERE memory_id=(SELECT memory_id FROM memory_upkeep WHERE agent_id=$1 AND tenant_id=$2 ORDER BY queued_at,memory_id LIMIT 1)
		RETURNING generation`, f.agent, f.tenant).Scan(&generation)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(f.ctx, 3*time.Second)
	defer cancel()
	if _, err := f.eng.Evolve(ctx, f.agent, f.tenant); err != nil {
		t.Fatalf("evolve while writer holds queue row: %v", err)
	}
	if err := writer.Commit(f.ctx); err != nil {
		t.Fatal(err)
	}
	var remaining uuid.UUID
	if err := f.pool.QueryRow(f.ctx, "SELECT generation FROM memory_upkeep WHERE agent_id=$1 AND tenant_id=$2", f.agent, f.tenant).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if n := f.count(pending); n != 1 || remaining != generation {
		t.Fatalf("got %d pending jobs, want only the replacement generation", n)
	}
	if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
		t.Fatal(err)
	}
	if n := f.count(pending); n != 0 {
		t.Fatalf("%d jobs left after retry", n)
	}
}
