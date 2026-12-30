// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"github.com/google/uuid"
	"testing"
)

func TestBreakOnlyExactTies(t *testing.T) {
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	order := []uuid.UUID{a, b, c}
	preferEvidence(order, map[uuid.UUID]float32{a: 2, b: 1, c: 1}, map[uuid.UUID]bool{c: true})
	if order[0] != a || order[1] != c || order[2] != b {
		t.Fatal(order)
	}
}
