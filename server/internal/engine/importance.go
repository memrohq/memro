// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"encoding/json"
	"sort"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
)

// FitRecallBudget selects whole eligible rows, without reordering or modifying
// cached results. A band is anchored at its first hit to prevent drift.
func FitRecallBudget(rows []domain.SearchResult, tokens int) ([]domain.SearchResult, bool) {
	cost := make([]int, len(rows))
	order := make([]int, len(rows))
	for i, r := range rows {
		b, err := json.Marshal(r)
		if err != nil {
			return []domain.SearchResult{}, true
		}
		cost[i] = len(b)
		order[i] = i
	}
	relevance := func(r domain.SearchResult) float64 {
		if r.Similarity != nil {
			return float64(*r.Similarity)
		}
		return float64(r.Score)
	}
	for i := 0; i < len(rows); {
		end := i + 1
		base := relevance(rows[i])
		for end < len(rows) && base > 0 && rows[end].ProjectScoped == rows[i].ProjectScoped &&
			relevance(rows[end]) >= base*0.9-1e-7 && relevance(rows[end]) <= base {
			end++
		}
		band := order[i:end]
		sort.SliceStable(band, func(a, b int) bool { return rows[band[a]].Importance > rows[band[b]].Importance })
		i = end
	}
	left := tokens*4 - len(`{"results":[]}`)
	for i, n := range cost {
		left -= n
		if i > 0 {
			left--
		}
	}
	if left >= 0 {
		return rows, false
	}
	left = tokens*4 - len(`{"results":[],"budget_exceeded":true}`)
	kept := make([]bool, len(rows))
	comma := 0
	for _, i := range order {
		if cost[i]+comma <= left && !rows[i].IsSuperseded && rows[i].SupersededBy == nil {
			kept[i] = true
			left -= cost[i] + comma
			comma = 1
		}
	}
	out := make([]domain.SearchResult, 0, len(rows))
	for i, r := range rows {
		if kept[i] {
			out = append(out, r)
		}
	}
	return out, true
}

// Only reorder contiguous exact ties after project and evidence ranking.
func preferImportance(order []uuid.UUID, scores map[uuid.UUID]float32, weights map[uuid.UUID]int) {
	if len(weights) == 0 {
		return
	}
	for start := 0; start < len(order); {
		end := start + 1
		for end < len(order) && scores[order[end]] == scores[order[start]] {
			end++
		}
		band := order[start:end]
		sort.SliceStable(band, func(i, j int) bool { return weights[band[i]] > weights[band[j]] })
		start = end
	}
}
