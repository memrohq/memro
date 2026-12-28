// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"fmt"
	"math/rand"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/domain"
)

var comparisonNotes = []string{
	"The billing contact is Marco.", "billing contact: Ana",
	"We deploy on Tuesdays", "We moved deployments to Fridays",
	"Ana moved to Berlin", "Ana is in Paris", "Ana is in the design team",
	"Never use npm", "We use npm for packaging", "I love coffee", "I hate coffee",
	"I collected 50 coins", "I collected 75 coins", "Invoice 1042", "Invoice 1043",
	"Build the Linux deployment package", "Build the Linux deployment package!",
	"The endpoint is db-old.internal:5432", "The endpoint migrated to db-new.internal:5432",
	"The owner is John. The backup is Mira.", "", "東京で会いましょう",
}

// Compare the batch path with independent pair checks in the original traversal
// order. Multiple corrections can update the same superseded-by pointer.
func TestBatchContradictionsMatchPairs(t *testing.T) {
	rng := rand.New(rand.NewSource(520))
	for trial := 0; trial < 60; trial++ {
		agg, count := trial%3 == 1, trial%3 == 2
		got := make([]domain.SearchResult, rng.Intn(16)+1)
		for i := range got {
			stamp := time.Unix(int64(rng.Intn(6)), 0)
			got[i] = domain.SearchResult{MemoryID: fmt.Sprint(i), Content: comparisonNotes[rng.Intn(len(comparisonNotes))], Validity: domain.Validity{ValidFrom: &stamp}}
			if rng.Intn(7) == 0 {
				got[i].ValidFrom = nil
			}
		}
		want := slices.Clone(got)
		for i, a := range want {
			for j := i + 1; j < len(want); j++ {
				b := want[j]
				if hasDecisionParagraph(a.Content) || hasDecisionParagraph(b.Content) {
					continue
				}
				if DetectContradictionWithIntent(a.Content, b.Content, agg) < 0.7 && (agg || count || !NearDuplicate(a.Content, b.Content)) {
					continue
				}
				x, y := effectiveTime(a), effectiveTime(b)
				if x.IsZero() || y.IsZero() || x.Equal(y) {
					continue
				}
				older, newer := i, j
				if x.After(y) {
					older, newer = j, i
				}
				want[older].IsSuperseded = true
				want[older].SupersededBy = &want[newer].MemoryID
			}
		}
		resolveSearchContradictions(got, nil, agg, count)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("trial %d: got %+v, want %+v", trial, got, want)
		}
	}
}

func BenchmarkResolveRecall(b *testing.B) {
	for _, n := range []int{2, 10, 50} {
		b.Run(fmt.Sprint(n), func(b *testing.B) {
			notes := make([]domain.SearchResult, n)
			for i := range notes {
				stamp := time.Unix(int64(i), 0)
				notes[i] = domain.SearchResult{MemoryID: fmt.Sprint(i), Content: comparisonNotes[i%len(comparisonNotes)], Validity: domain.Validity{ValidFrom: &stamp}}
			}
			results := make([]domain.SearchResult, n)
			for b.Loop() {
				copy(results, notes)
				resolveSearchContradictions(results, nil)
			}
		})
	}
}
