// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/engine"
)

func TestFreshAcrossIndependentEngines(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	ctx := t.Context()
	reader := engine.New(e.st.Pool, nil, nil)
	q := domain.SearchQuery{AgentID: a.id, Mode: "keyword", Query: "freshness", Limit: 10}
	check := func(want string) {
		t.Helper()
		res, err := reader.Search(ctx, q, uuid.Nil)
		if err != nil {
			t.Fatal(err)
		}
		if want == "" && len(res.Results) == 0 {
			return
		}
		if len(res.Results) != 1 || res.Results[0].Content != want {
			t.Fatalf("search returned %+v, expected %q", res.Results, want)
		}
	}
	check("")
	id := e.remember(a, "freshness original", "semantic")
	check("freshness original")
	code, b := e.do(&a, "v2", "PUT", "/memory/"+id, j(map[string]string{"content": "freshness corrected", "reason": "corrected"}), nil)
	e.must(200, code, b, "correct memory")
	check("freshness corrected")
}

// Use competing transactions on a real pool. Exactly one may replace an ID.
func TestConcurrentCorrectionsLeaveOneLiveVersion(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	old := uuid.MustParse(e.remember(a, "initial text", "episodic"))
	ctx := t.Context()
	m, err := e.st.GetMemory(ctx, old, a.id, uuid.Nil)
	if err != nil || m == nil {
		t.Fatalf("get original: %v", err)
	}
	type outcome struct {
		changed bool
		err     error
	}
	done := make(chan outcome, 2)
	start := make(chan struct{})
	for range 2 {
		replacement := *m
		replacement.ID = uuid.New()
		replacement.Content = replacement.ID.String()
		go func() {
			<-start
			changed, err := e.st.ReplaceMemory(ctx, old, &replacement, "correction")
			done <- outcome{changed, err}
		}()
	}
	close(start)
	first, second := <-done, <-done
	if first.err != nil || second.err != nil || first.changed == second.changed {
		t.Fatalf("expected exactly one writer: %+v %+v", first, second)
	}
	rows, err := e.st.AllMemories(ctx, a.id, uuid.Nil)
	if err != nil || len(rows) != 1 || rows[0].ID == old {
		t.Fatalf("expected one replacement, got %v (%v)", rows, err)
	}
}
