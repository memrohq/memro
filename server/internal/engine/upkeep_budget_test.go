// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/engine"
)

func TestUpkeepSoftDeadlineCommitsOnlyProcessedJobs(t *testing.T) {
	f := newEvolveFixture(t)
	f.insert("The billing contact is Marco", "semantic", time.Now().Add(-time.Hour))
	f.insert("The billing contact is Ana", "semantic", time.Now())
	f.insert("Invoices use cents", "semantic", time.Now())
	// Simulate consolidation having used the soft budget. The outer transaction
	// is still live. Finish one job and retain both its edge and the other jobs.
	if _, err := engine.EvolveForTest(f.eng, f.ctx, f.agent, f.tenant, 8, time.Now().Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	const edges = `SELECT count(*) FROM memory_relations r JOIN memories m ON m.id=r.source_memory_id
		WHERE m.agent_id=$1 AND m.tenant_id=$2 AND r.relation_type='updates'`
	if n := f.count(queued); n != 2 {
		t.Fatalf("expected two pending jobs, got %d", n)
	}
	if n := f.count(edges); n != 1 {
		t.Fatalf("first job lost its correction, got %d edges", n)
	}
	if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
		t.Fatal(err)
	}
	if f.count(queued) != 0 || f.count(edges) != 1 {
		t.Fatal("manual retry must drain the queue without duplicating the correction")
	}
}
