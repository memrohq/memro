// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"reflect"
	"testing"

	"github.com/google/uuid"
)

func TestPickMMRUsesNoveltyAfterSessionCoverage(t *testing.T) {
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	order := []uuid.UUID{a, b, c}
	groups := map[uuid.UUID]string{a: "session-a", b: "session-b", c: "session-b"}
	content := map[uuid.UUID]string{
		a: "red apple orchard harvest",
		b: "red apple orchard harvest report",
		c: "blue ocean fishing trip",
	}
	scores := map[uuid.UUID]float32{a: 1, b: .98, c: .8}

	got := pickMMR(order, groups, content, scores, 3, 2)
	if len(got) != 3 || got[0] != a || got[1] != b || got[2] != c {
		t.Fatalf("MMR should preserve session leaders before selecting novel fill: %v", got)
	}
}

func TestDecomposeQueryFindsDistinctClauses(t *testing.T) {
	got := decomposeQuery("When did we move to Lisbon and which hotel did we choose?")
	want := []string{"When did we move to Lisbon", "which hotel did we choose"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("decomposeQuery = %#v, want %#v", got, want)
	}
	if got := decomposeQuery("What time did we arrive?"); len(got) != 0 {
		t.Fatalf("single-part query decomposition = %#v", got)
	}
}

func TestPickMMRUsesTwoPerSessionCap(t *testing.T) {
	ids := make([]uuid.UUID, 0, 5)
	groups := map[uuid.UUID]string{}
	content := map[uuid.UUID]string{}
	scores := map[uuid.UUID]float32{}
	for i := 0; i < 5; i++ {
		id := uuid.New()
		ids = append(ids, id)
		groups[id] = "same-session"
		content[id] = "shared deployment notes"
		scores[id] = 1 - float32(i)/10
	}
	got := pickMMR(ids, groups, content, scores, 5, 2)
	if len(got) != 2 {
		t.Fatalf("got %d results for one session with cap 2: %v", len(got), got)
	}
}

func TestPickMMRPreservesRankForInitialSessionCoverage(t *testing.T) {
	a1, a2, b, c := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	order := []uuid.UUID{a1, a2, b, c}
	groups := map[uuid.UUID]string{a1: "a", a2: "a", b: "b", c: "c"}
	content := map[uuid.UUID]string{a1: "deploy production config", a2: "deployment notes production config", b: "ocean fishing vacation", c: "unrelated garden flowers"}
	scores := map[uuid.UUID]float32{a1: 1, a2: .99, b: .98, c: .97}
	got := pickMMR(order, groups, content, scores, 3, 2)
	if len(got) != 3 || got[0] != a1 || got[1] != b || got[2] != c {
		t.Fatalf("first distinct sessions should follow hybrid rank before MMR fill: %v", got)
	}
}
