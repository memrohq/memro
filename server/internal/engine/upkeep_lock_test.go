// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/engine"
)

func TestEvolveSkipsBusyUpkeepGeneration(t *testing.T) {
	f := newEvolveFixture(t)
	f.insert("The library has a courtyard", "semantic", time.Now())
	f.insert("Oranges grow in Florida", "semantic", time.Now())
	const pending = "SELECT count(*) FROM memory_upkeep WHERE agent_id=$1 AND tenant_id=$2"
	if n := f.count(pending); n != 2 {
		t.Fatalf("queued %d jobs, want 2", n)
	}

	// Simulate a writer starting after selection, while the outer transaction
	// is still open. The probe must have released all of its row locks.
	turn, err := f.pool.Begin(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.Rollback(f.ctx)
	jobs, err := engine.ChangedMemoriesForTest(f.ctx, turn, f.agent, f.tenant, 8)
	if err != nil || len(jobs) != 2 {
		t.Fatalf("probe returned %d jobs: %v", len(jobs), err)
	}
	// Hold a replacement generation open as the embedding trigger does.
	writer, err := f.pool.Begin(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback(f.ctx)
	var generation uuid.UUID
	err = writer.QueryRow(f.ctx, `UPDATE memory_upkeep SET generation=gen_random_uuid()
		WHERE memory_id=(SELECT memory_id FROM memory_upkeep WHERE agent_id=$1 AND tenant_id=$2 ORDER BY queued_at,memory_id LIMIT 1 FOR UPDATE NOWAIT)
		RETURNING generation`, f.agent, f.tenant).Scan(&generation)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(f.ctx, 3*time.Second)
	defer cancel()
	if err := engine.FinishUpkeepForTest(ctx, turn, jobs); err != nil {
		t.Fatalf("finish while writer holds queue row: %v", err)
	}
	if err := turn.Commit(ctx); err != nil {
		t.Fatal(err)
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

func TestUpkeepProgressPastBusyBatch(t *testing.T) {
	f := newEvolveFixture(t)
	for i := range 10 {
		f.insert(fmt.Sprintf("reference number %d", i), "semantic", time.Now())
	}
	writer, err := f.pool.Begin(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback(f.ctx)
	tag, err := writer.Exec(f.ctx, `SELECT memory_id FROM memory_upkeep
		WHERE agent_id=$1 AND tenant_id=$2 ORDER BY queued_at,memory_id LIMIT 8 FOR UPDATE`, f.agent, f.tenant)
	if err != nil || tag.RowsAffected() != 8 {
		t.Fatalf("lock first batch: %v, %v", tag, err)
	}
	turn, err := f.pool.Begin(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.Rollback(f.ctx)
	jobs, err := engine.ChangedMemoriesForTest(f.ctx, turn, f.agent, f.tenant, 8)
	if err != nil || len(jobs) != 2 {
		t.Fatalf("expected the two unlocked jobs, got %d: %v", len(jobs), err)
	}
	if err := engine.FinishUpkeepForTest(f.ctx, turn, jobs); err != nil {
		t.Fatal(err)
	}
	if err := turn.Commit(f.ctx); err != nil {
		t.Fatal(err)
	}
	if n := f.count(queued); n != 8 {
		t.Fatalf("expected only the busy batch left, got %d jobs", n)
	}
	if err := writer.Rollback(f.ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := f.eng.Evolve(f.ctx, f.agent, f.tenant); err != nil {
		t.Fatal(err)
	}
	if n := f.count(queued); n != 0 {
		t.Fatalf("%d jobs still pending after writer rollback", n)
	}
}
