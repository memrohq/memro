// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
)

const queued = "SELECT count(*) FROM memory_upkeep WHERE agent_id=$1 AND tenant_id=$2"

func TestUpkeepRechecksVectorNeighboursAndIgnoresReads(t *testing.T) {
	f := newEvolveFixture(t)
	f.eng = engine.New(f.pool, embed.New("openai", "fixture", "", "", "", 1), dummyIndexer{})
	now := time.Now()
	f.insert("I love spicy food", "profile", now.Add(-time.Hour), "project")
	f.insert("I love spicy food", "profile", now.Add(-time.Hour), "other")
	for i := range 12 {
		f.insert(fmt.Sprintf("I hate spicy food at cafe %d", i), "profile", now.Add(-time.Minute), "project")
	}
	f.insert("I hate spicy food", "profile", now, "project")
	run := func() {
		t.Helper()
		if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
			t.Fatal(err)
		}
	}
	// Simulate the earlier memories having already been processed.
	if _, err := f.pool.Exec(f.ctx, `DELETE FROM memory_upkeep WHERE agent_id=$1`, f.agent); err != nil {
		t.Fatal(err)
	}
	exec := func(sql string) {
		t.Helper()
		if _, err := f.pool.Exec(f.ctx, sql, f.agent); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE memories SET access_count=1,last_accessed_at=now() WHERE agent_id=$1`)
	if f.count(queued) != 0 {
		t.Fatal("reads queued upkeep")
	}
	exec(`UPDATE memories SET content=content WHERE agent_id=$1 AND content='I hate spicy food'`)
	run()
	const targets = `SELECT count(*) FROM memory_relations r JOIN memories m ON r.target_memory_id=m.id
 JOIN memories n ON r.source_memory_id=n.id WHERE m.agent_id=$1 AND m.tenant_id=$2 AND r.relation_type='updates'
 AND m.content='I love spicy food' AND n.content='I hate spicy food'`
	if f.count(targets) != 0 {
		t.Fatal("fixture must place original outside keyword shortlist")
	}
	exec(`INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,tenant_id,agent_id,'candidate',2,'[1,0]' FROM memories WHERE agent_id=$1 AND content IN ('I love spicy food','I hate spicy food')`)
	exec(`DELETE FROM memory_upkeep WHERE memory_id IN (SELECT id FROM memories WHERE agent_id=$1 AND content='I love spicy food')`)
	run()
	if f.count(targets) != 0 {
		t.Fatal("staged model changed active upkeep rankings")
	}
	exec(`INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,tenant_id,agent_id,'fixture',2,'[1,0]' FROM memories WHERE agent_id=$1 AND content IN ('I love spicy food','I hate spicy food')`)
	exec(`DELETE FROM memory_upkeep WHERE memory_id IN (SELECT id FROM memories WHERE agent_id=$1 AND content='I love spicy food')`)
	if f.count(queued) != 1 {
		t.Fatal("missing embedding job")
	}
	run()
	if f.count(targets) != 1 || f.count(targets+" AND m.project_id='other'") != 0 {
		t.Fatal("expected only same-project supersession")
	}
	if f.count(queued) != 0 {
		t.Fatal("queue did not drain")
	}
	run()
	if f.count(targets) != 1 {
		t.Fatal("repeated work")
	}
}

func TestBackgroundConsolidation(t *testing.T) {
	f := newEvolveFixture(t)
	now := time.Now()
	for i := range 2 {
		f.insert(fmt.Sprintf("episode %d", i), "episodic", now.Add(-time.Hour), "p")
	}
	if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
		t.Fatal(err)
	}
	f.insert("episode three", "episodic", now, "p")
	ctx, cancel := context.WithTimeout(f.ctx, 10*time.Second)
	done := make(chan struct{})
	go func() { defer close(done); f.eng.RunUpkeep(ctx) }()
	defer func() { cancel(); <-done }()
	for f.count(`SELECT count(*) FROM memories WHERE agent_id=$1 AND tenant_id=$2 AND memory_type='semantic' AND project_id='p'`) != 1 {
		select {
		case <-ctx.Done():
			t.Fatal("worker did not consolidate")
		case <-time.After(50 * time.Millisecond):
		}
	}
	if f.count(`SELECT count(*) FROM memories WHERE agent_id=$1 AND tenant_id=$2 AND memory_type='episodic'`) != 3 {
		t.Fatal("episode history lost")
	}
}

func TestSummaryQueueDrainsAcrossReplicas(t *testing.T) {
	f := newEvolveFixture(t)
	now := time.Now()
	for i := range 3 {
		f.insert(fmt.Sprintf("episode %d", i), "episodic", now.Add(-time.Hour), "p")
	}
	f.insert("The billing contact is Marco", "semantic", now.Add(-time.Hour), "p")
	f.insert("The billing contact is Ana", "semantic", now, "p")
	run := func() error {
		_, err := f.eng.Evolve(f.ctx, f.agent, f.tenant)
		return err
	}
	if err := run(); err != nil {
		t.Fatal(err)
	}
	if n := f.count(queued); n != 1 {
		t.Fatalf("want one queued summary, got %d", n)
	}
	// Requeue the facts, as when their embeddings arrive. Independent
	// transactions must not duplicate the link or consolidate the summary.
	if _, err := f.pool.Exec(f.ctx, `UPDATE memories SET content=content WHERE agent_id=$1 AND content LIKE 'The billing contact%'`, f.agent); err != nil {
		t.Fatal(err)
	}
	errs := make(chan error, 2)
	for range 2 {
		go func() { errs <- run() }()
	}
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	if n := f.count(queued); n != 0 {
		t.Fatalf("queue did not drain: %d", n)
	}
	if n := f.count(`SELECT count(*) FROM memories WHERE agent_id=$1 AND tenant_id=$2 AND content LIKE 'Consolidated Summary:%'`); n != 1 {
		t.Fatalf("got %d summaries", n)
	}
	if n := f.count(`SELECT count(*) FROM memory_relations r JOIN memories m ON m.id=r.source_memory_id WHERE m.agent_id=$1 AND m.tenant_id=$2 AND r.relation_type='updates'`); n != 1 {
		t.Fatalf("got %d updates", n)
	}
}

func TestUpkeepWritesDistinctUpdateMetadata(t *testing.T) {
	f := newEvolveFixture(t)
	now := time.Now()
	for i, content := range []string{"I love spicy food", "I hate spicy food", "The billing contact is Marco", "The billing contact is Ana"} {
		f.insert(content, "semantic", now.Add(time.Duration(i-4)*time.Hour), "p")
	}
	if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM memory_relations r JOIN memories m ON m.id=r.source_memory_id
 WHERE r.created_by=$1 AND r.tenant_id=$2 AND r.relation_type='updates'
 AND r.metadata->>'basis'='contradiction' AND abs((r.metadata->>'confidence')::float-r.confidence)<0.00001
 AND m.content IN ('I hate spicy food','The billing contact is Ana')`); n != 2 {
		t.Fatalf("expected two independent update edges with metadata, got %d", n)
	}
}
