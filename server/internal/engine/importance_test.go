// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

func TestImportanceTieAndBudget(t *testing.T) {
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	order := []uuid.UUID{a, b, c}
	preferImportance(order, map[uuid.UUID]float32{a: 1, b: 1, c: 0.1}, map[uuid.UUID]int{a: -1, b: 1, c: 1})
	if order[0] != b || order[1] != a || order[2] != c {
		t.Fatal(order)
	}
	rows := []domain.SearchResult{{MemoryID: "status", Content: "alpha beta gamma delta epsilon zeta eta theta iota kappa", Score: 1, Importance: 1},
		{MemoryID: "rule", Content: "alpha beta gamma delta epsilon zeta eta theta iota", Score: 0.9, Importance: 3}}
	if all, cut := FitRecallBudget(rows, 1000); cut || all[0].MemoryID != "status" {
		t.Fatal(all)
	}
	for _, tc := range []struct {
		score   float32
		project bool
		want    string
	}{{0.9, false, "rule"}, {0.5, false, "status"}, {0.9, true, "status"}} {
		rows[1].Score = tc.score
		rows[1].ProjectScoped = tc.project
		got, cut := FitRecallBudget(rows, 80)
		if !cut || len(got) != 1 || got[0].MemoryID != tc.want || rows[0].MemoryID != "status" {
			t.Fatal(got)
		}
	}
}
