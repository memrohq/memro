// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"context"
	"fmt"
	"strconv"
	"strings"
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

func TestEvolveLeavesLongTranscriptsIntact(t *testing.T) {
	f := newEvolveFixture(t)
	at := time.Now().Add(-time.Hour)
	for i := range 4 {
		f.insert(fmt.Sprintf("Transcript %d: %s", i, strings.Repeat("word ", 1800)), "episodic", at.Add(time.Duration(i)*time.Second))
	}
	for i := range 3 {
		f.insert(fmt.Sprintf("Short event %d", i), "episodic", at.Add(time.Duration(i+10)*time.Second))
	}
	for range 2 {
		if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
			t.Fatal(err)
		}
	}
	const base = `SELECT count(*) FROM memories WHERE agent_id=$1 AND tenant_id=$2`
	if n := f.count(base + ` AND char_length(content)>10000`); n != 0 {
		t.Fatalf("%d generated memories exceed the API content limit", n)
	}
	if n := f.count(base + ` AND memory_type='episodic' AND content LIKE 'Transcript %' AND confidence=1`); n != 4 {
		t.Fatalf("%d long source memories kept their confidence", n)
	}
	if n := f.count(base + ` AND content='Consolidated Summary: Short event 0; Short event 1; Short event 2'`); n != 1 {
		t.Fatalf("short events summarized %d times", n)
	}
}

func TestEvolveRecurringLessons(t *testing.T) {
	f := newEvolveFixture(t)
	const lesson = "Lesson: Run migrations before starting the billing workers."
	const other = "Lesson: Never run migrations before starting the billing workers."
	const summaries = "SELECT count(*) FROM memories WHERE agent_id=$1 AND tenant_id=$2 AND memory_type='semantic'"
	const edges = "SELECT count(*) FROM memory_relations r JOIN memories m ON m.id=r.source_memory_id WHERE m.agent_id=$1 AND m.tenant_id=$2 AND r.relation_type='derives'"
	at := time.Now().Add(-time.Hour)
	add := func(number int, text, project string) {
		f.insert(fmt.Sprintf("Incident %d resolved.\n%s", number, text), "episodic", at.Add(time.Duration(number)*time.Second), project)
	}
	run := func() {
		t.Helper()
		if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
			t.Fatal(err)
		}
	}
	add(1, lesson, "shop")
	add(2, lesson, "shop")
	add(3, other, "shop")
	add(4, lesson, "other")
	run()
	if f.count(summaries) != 0 || f.count(edges) != 0 {
		t.Fatal("different projects and a negated lesson must not count toward repetition")
	}
	add(5, lesson, "shop")
	run()
	if f.count(summaries+" AND project_id='shop' AND content='"+lesson+"' AND source='evolve' AND author_type='system' AND visibility='private'") != 1 {
		t.Fatal("expected one exact, attributed lesson without the incident details")
	}
	if f.count(edges) != 3 || f.count(edges+" AND m.project_id='shop' AND m.content LIKE '%"+lesson+"' AND m.confidence=1") != 3 {
		t.Fatal("the three supporting incidents must remain intact and individually linked")
	}
	add(6, lesson, "shop")
	run()
	run()
	if f.count(summaries) != 1 || f.count(edges) != 4 || f.count(queued) != 0 {
		t.Fatal("new evidence should attach to the same lesson and the queue should drain")
	}
}

func TestRecurringLessonNeedsDistinctCurrentEvidence(t *testing.T) {
	f := newEvolveFixture(t)
	const summaries = "SELECT count(*) FROM memories WHERE agent_id=$1 AND tenant_id=$2 AND memory_type='semantic'"
	const edges = "SELECT count(*) FROM memory_relations r JOIN memories m ON m.id=r.source_memory_id WHERE m.agent_id=$1 AND m.tenant_id=$2 AND r.relation_type='derives'"
	at := time.Now().Add(-time.Hour)
	add := func(context, lesson string) { f.insert(context+"\nLesson: "+lesson, "episodic", at, "operations") }
	run := func() {
		t.Helper()
		if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
			t.Fatal(err)
		}
	}
	for range 3 {
		add("Replay of incident A", "Limit exports to 1000 rows.")
	}
	add("Incident B", "Limit exports to 1000 rows.")
	add("Incident C", "Limit exports to 5000 rows.")
	add("Incident D", "Limit exports to 1000 rows.")
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO memory_relations(id,tenant_id,source_memory_id,target_memory_id,relation_type,confidence,created_by)
		SELECT gen_random_uuid(), $2, newer.id, old.id, 'updates', 1, $1 FROM memories newer, memories old
		WHERE newer.agent_id=$1 AND old.agent_id=$1 AND newer.content LIKE 'Incident C%' AND old.content LIKE 'Incident D%'`, f.agent, f.tenant); err != nil {
		t.Fatal(err)
	}
	run()
	if f.count(summaries) != 0 {
		t.Fatal("replays, different numbers or a replaced episode counted as corroboration")
	}
	add("Incident E", "Limit exports to 1000 rows.")
	run()
	if f.count(summaries) != 1 || f.count(edges) != 5 {
		t.Fatal("expected three distinct observations and their replay history")
	}
	if _, err := f.pool.Exec(f.ctx, `UPDATE memories SET valid_until=now() WHERE agent_id=$1 AND memory_type='semantic'`, f.agent); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"F", "G", "H"} {
		add("Incident "+id, "Limit exports to 1000 rows.")
	}
	run()
	if f.count(summaries) != 1 || f.count(edges) != 5 {
		t.Fatal("expired lesson revived or received new evidence")
	}
}

func TestRecurringLessonsOnlyRevisitChangedGroups(t *testing.T) {
	f := newEvolveFixture(t)
	add := func(project, lesson string, number int) {
		f.insert(fmt.Sprintf("Run %d.\nLesson: %s", number, lesson), "episodic", time.Now().Add(-time.Minute), project)
	}
	// Older episodes already seen by upkeep must not be revisited because
	// the same lesson changed in a different project.
	for i := range 3 {
		add("billing", "Check invoices.", i)
	}
	if _, err := f.pool.Exec(f.ctx, "DELETE FROM memory_upkeep WHERE agent_id=$1", f.agent); err != nil {
		t.Fatal(err)
	}
	add("billing", "Retry imports.", 1)
	add("shop", "Check invoices.", 1)
	run := func(want int) {
		t.Helper()
		result, err := f.eng.Evolve(f.ctx, f.agent, f.tenant)
		if err != nil {
			t.Fatal(err)
		}
		if result.MemoriesEvolved != want {
			t.Fatalf("linked %d episodes, want %d", result.MemoriesEvolved, want)
		}
	}
	run(0)
	add("billing", "Check invoices.", 3)
	run(4)
}

func TestRecurringLessonsResumeAtBatchBoundary(t *testing.T) {
	f := newEvolveFixture(t)
	add := func(round int) {
		for i := range 18 {
			f.insert(fmt.Sprintf("Run %d finished.\nLesson: Use isolated fixture %d.", round, i), "episodic", time.Now().Add(-time.Minute), "shop")
		}
	}
	run := func() {
		t.Helper()
		result, err := f.eng.Evolve(f.ctx, f.agent, f.tenant)
		if err != nil {
			t.Fatal(err)
		}
		if result.MemoriesEvolved > 50 {
			t.Fatalf("exceeded work bound: %d", result.MemoriesEvolved)
		}
	}
	add(1)
	add(2)
	run()
	add(3)
	for range 4 {
		run()
	}
	if got := f.count("SELECT count(*) FROM memories WHERE agent_id=$1 AND tenant_id=$2 AND memory_type='semantic'"); got != 18 {
		t.Fatalf("got %d lessons, want all 18 after crossing the 50-episode batch boundary", got)
	}
	if f.count(queued) != 0 {
		t.Fatal("upkeep did not drain")
	}
}

// Same source load on both versions. The older engine builds a chronological
// digest. The lesson-aware engine links the incidents to one reusable line.
func BenchmarkRepeatedLesson(b *testing.B) {
	f := newEvolveFixture(b)
	at := time.Now().Add(-time.Hour)
	for round := 0; b.Loop(); round++ {
		b.StopTimer()
		for i := range 8 {
			f.insert(fmt.Sprintf("Worker %d run %d completed.\nLesson: Run migrations before starting the billing workers.", i, round), "episodic", at, "billing")
		}
		b.StartTimer()
		result, err := f.eng.Evolve(f.ctx, f.agent, f.tenant)
		if err != nil {
			b.Fatal(err)
		}
		if result.MemoriesEvolved != 8 {
			b.Fatalf("linked %d of 8 sources", result.MemoriesEvolved)
		}
	}
}

// Three new incidents in a project with many unrelated singleton lessons.
// The history is already processed, so only the new evidence should be grouped.
func BenchmarkLessonHistory(b *testing.B) {
	f := newEvolveFixture(b)
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO memories
		(id,agent_id,tenant_id,project_id,content,memory_type,visibility,created_at,document_date,confidence,last_accessed_at)
		SELECT gen_random_uuid(),$1,$2,'billing','Incident '||i||E'.\nLesson: Use fixture '||i||'.',
			'episodic','private',now(),now(),1,now() FROM generate_series(1,10000) i`, f.agent, f.tenant); err != nil {
		b.Fatal(err)
	}
	if _, err := f.pool.Exec(f.ctx, "DELETE FROM memory_upkeep WHERE agent_id=$1", f.agent); err != nil {
		b.Fatal(err)
	}
	if _, err := f.pool.Exec(f.ctx, "ANALYZE memories; ANALYZE memory_relations; ANALYZE memory_upkeep"); err != nil {
		b.Fatal(err)
	}
	for round := 0; b.Loop(); round++ {
		b.StopTimer()
		for i := range 3 {
			f.insert(fmt.Sprintf("New event %d.\nLesson: Enforce policy %d.", i, round), "episodic", time.Now().Add(-time.Minute), "billing")
		}
		b.StartTimer()
		result, err := f.eng.Evolve(f.ctx, f.agent, f.tenant)
		if err != nil {
			b.Fatal(err)
		}
		if result.MemoriesEvolved != 3 {
			b.Fatalf("linked %d of 3 sources", result.MemoriesEvolved)
		}
	}
}

func TestIndependentLessonsSurviveUpkeep(t *testing.T) {
	f := newEvolveFixture(t)
	for _, lesson := range []string{"Run migrations before starting the billing workers.", "Retry failed imports with exponential backoff."} {
		for i := range 3 {
			f.insert(fmt.Sprintf("Incident %d resolved.\nLesson: %s", i, lesson), "episodic", time.Now().Add(-time.Hour), "shop")
		}
		// A second pass processes the generated semantic memory itself.
		for range 2 {
			if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
				t.Fatal(err)
			}
		}
	}
	if f.count(`SELECT count(*) FROM memories WHERE agent_id=$1 AND tenant_id=$2 AND source='evolve'`) != 2 {
		t.Fatal("expected two separate lessons")
	}
	if f.count(`SELECT count(*) FROM memory_relations r JOIN memories m ON r.target_memory_id=m.id
		WHERE m.agent_id=$1 AND m.tenant_id=$2 AND m.source='evolve' AND r.relation_type='updates'`) != 0 {
		t.Fatal("an unrelated lesson was superseded")
	}
}

func TestLessonReplacementValidity(t *testing.T) {
	f := newEvolveFixture(t)
	at := time.Now().Add(-time.Hour)
	add := func(i int) {
		f.insert(fmt.Sprintf("Incident %d.\nLesson: Use isolated fixtures.", i), "episodic", at, "shop")
	}
	for i := range 3 {
		add(i)
	}
	f.insert("Upcoming replacement", "semantic", at, "shop")
	exec := func(sql string) {
		t.Helper()
		if _, err := f.pool.Exec(f.ctx, sql, f.agent); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE memories SET valid_from=now()+interval '1 day' WHERE agent_id=$1 AND memory_type='semantic'`)
	link := func(predicate string) {
		exec(`INSERT INTO memory_relations(id,tenant_id,source_memory_id,target_memory_id,relation_type,confidence,created_by)
			SELECT gen_random_uuid(),n.tenant_id,n.id,m.id,'updates',1,$1 FROM memories n JOIN memories m ON m.agent_id=n.agent_id
			WHERE n.agent_id=$1 AND n.content='Upcoming replacement' AND ` + predicate)
	}
	check := func(want int) {
		t.Helper()
		if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
			t.Fatal(err)
		}
		got := f.count(`SELECT count(*) FROM memory_relations r JOIN memories m ON r.target_memory_id=m.id
			WHERE m.agent_id=$1 AND m.tenant_id=$2 AND m.source='evolve' AND r.relation_type='derives'`)
		if got != want {
			t.Fatalf("got %d evidence links, want %d", got, want)
		}
	}
	link("m.content LIKE 'Incident 0.%'")
	check(3)
	link("m.source='evolve'")
	add(3)
	check(4)
	exec(`UPDATE memories SET valid_from=NULL,valid_until=now()-interval '1 minute' WHERE agent_id=$1 AND content='Upcoming replacement'`)
	add(4)
	check(5)
	exec(`UPDATE memories SET valid_until=NULL,fact_status='planned' WHERE agent_id=$1 AND content='Upcoming replacement'`)
	add(5)
	check(6)
	exec(`UPDATE memories SET fact_status='confirmed' WHERE agent_id=$1 AND content='Upcoming replacement'`)
	// An older effective date cannot displace the later lesson.
	add(6)
	check(7)
	exec(`UPDATE memories SET valid_from=now() WHERE agent_id=$1 AND content='Upcoming replacement'`)
	add(7)
	check(7)
}
