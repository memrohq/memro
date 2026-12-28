// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import "time"

var EvolveForTest = (*Engine).evolve

// SetGraphBudget changes the graph expansion budget for a test and returns a restore func.
func SetGraphBudget(d time.Duration) (restore func()) {
	old := graphBudget
	graphBudget = d
	return func() { graphBudget = old }
}
