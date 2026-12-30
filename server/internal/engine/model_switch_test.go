// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/store"
)

// Two models with identical dimensions deliberately disagree on the nearest
// fact. Reuse both engines across backfill to exercise cached partial results.
func TestRecallDuringModelRebuild(t *testing.T) {
	f := newEvolveFixture(t)
	st := store.New(f.pool)
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, `{"data":[{"embedding":[1,0]}]}`)
	}))
	defer host.Close()
	reader := func(name string) *engine.Engine {
		return engine.New(f.pool, embed.New("openai", name, "fixture", "", host.URL, 8), nil)
	}
	original, candidate := reader("original"), reader("candidate")
	insert := func(content string) uuid.UUID {
		t.Helper()
		f.insert(content, "semantic", time.Now(), "shop")
		var id uuid.UUID
		if err := f.pool.QueryRow(f.ctx, "SELECT id FROM memories WHERE agent_id=$1 AND tenant_id=$2 AND content=$3", f.agent, f.tenant, content).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	first, second := insert("Freight invoices"), insert("Warehouse dispatch")
	write := func(id uuid.UUID, model string, vec []float32) {
		t.Helper()
		if err := st.UpsertEmbedding(f.ctx, id, f.tenant, f.agent, model, vec); err != nil {
			t.Fatal(err)
		}
	}
	near, far := []float32{1, 0}, []float32{0, 1}
	write(first, "original", near)
	write(second, "original", far)
	write(first, "candidate", far)
	q := domain.SearchQuery{AgentID: f.agent, ProjectID: "shop", Query: "logistics", Mode: "semantic", Limit: 2}
	check := func(e *engine.Engine, pending bool, want uuid.UUID, n int) {
		t.Helper()
		if got, err := e.IndexPending(f.ctx, q, f.tenant); err != nil || got != pending {
			t.Fatalf("pending = %t, want %t: %v", got, pending, err)
		}
		resp, err := e.Search(f.ctx, q, f.tenant)
		if err != nil {
			t.Fatal(err)
		}
		if len(resp.Results) != n || resp.Results[0].MemoryID != want.String() {
			t.Fatalf("want %d results led by %s, got %+v", n, want, resp.Results)
		}
	}
	check(original, false, first, 2)
	check(candidate, true, first, 1)
	// The missing vector must not hide a direct keyword hit while rebuilding.
	hybrid := q
	hybrid.Query, hybrid.Mode = "Warehouse", "hybrid"
	resp, err := candidate.Search(f.ctx, hybrid, f.tenant)
	if err != nil {
		t.Fatal(err)
	}
	// A keyword match with no candidate vector must not inherit a
	// similarity from the original model, even with equal dimensions.
	if !slices.ContainsFunc(resp.Results, func(r domain.SearchResult) bool {
		return r.MemoryID == second.String() && r.Similarity == nil
	}) {
		t.Fatalf("missing keyword-only result during rebuild: %+v", resp.Results)
	}
	write(second, "candidate", near)
	check(candidate, false, second, 2)
	check(original, false, first, 2)
}
