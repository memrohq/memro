// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var EvolveForTest = (*Engine).evolve

// SetGraphBudget changes the graph expansion budget for a test and returns a restore func.
func SetGraphBudget(d time.Duration) (restore func()) {
	old := graphBudget
	graphBudget = d
	return func() { graphBudget = old }
}

// Expose the selection boundary to test concurrent writers without sleeps.
var ChangedMemoriesForTest = changedMemories

func FinishUpkeepForTest(ctx context.Context, tx pgx.Tx, jobs []upkeepJob) error {
	var ids, versions []uuid.UUID
	for _, job := range jobs {
		ids = append(ids, job.memory.ID)
		versions = append(versions, job.generation)
	}
	return acknowledgeUpkeep(ctx, tx, ids, versions)
}
