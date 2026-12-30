// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/indexer"
)

func TestEmbeddingOutageAndBackfill(t *testing.T) {
	dead := fakeEmbeddings()
	dead.Close()
	e := setupWithEmbeddingURL(t, dead.URL)
	a := newAgent(t)
	e.register(a)
	id := e.remember(a, "Quartz invoice deploy", "semantic")
	if id == "" {
		t.Fatal("missing memory id")
	}
	for _, path := range []string{"/search?query=Quartz&mode=hybrid&min_similarity=0.4", "/search?query=Quartz&mode=semantic", "/search/temporal?query=Quartz"} {
		code, b := e.do(&a, "v2", "GET", path, nil, nil)
		e.must(200, code, b, path)
		if !strings.Contains(string(b), id) {
			t.Fatalf("%s failed to recall %s: %s", path, id, b)
		}
	}
	code, b := e.do(&a, "v2", "POST", "/coordination/claim", j(map[string]string{"resource": "repo/invoice.go", "session_id": "codex:example", "intent": "edit"}), nil)
	e.must(200, code, b, "claim")
	var claim modeClaim
	if json.Unmarshal(b, &claim) != nil || !claim.Granted {
		t.Fatalf("claim: %s", b)
	}
	pending, err := e.st.MemoriesNeedingEmbedding(t.Context(), "fake-64", 10000)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, m := range pending {
		if m.MemoryID.String() == id {
			found = true
			break
		}
	}
	if !found {
		t.Fatal("missing from backfill queue")
	}

	// Restart the indexer against the same store with a healthy model.
	live := fakeEmbeddings()
	defer live.Close()
	ix := indexer.New(e.st, embed.New("openai", "fake-64", "test-key", "", live.URL, 100))
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); ix.Run(ctx) }()
	defer func() { cancel(); <-done }()
	e.waitEmbedded(a, 1)
}

func TestDecomposedRecallStopsAfterModelFailure(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	e.remember(a, "Quartz invoice deploy", "semantic")
	var calls atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer model.Close()
	eng := engine.New(e.st.Pool, embed.New("openai", "fake-64", "test-key", "", model.URL, 100), nil)
	res, err := eng.Search(t.Context(), domain.SearchQuery{AgentID: a.id, Query: "Quartz invoice deploy and polar shipping export", Mode: "hybrid", QueryDecomposition: true, Limit: 10}, domain.DefaultTenantID)
	if err != nil || len(res.Results) == 0 {
		t.Fatalf("keyword fallback: %+v, %v", res, err)
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("model called %d times for one failed query", n)
	}
}

func TestStalledModelLeavesTimeForKeywordRecall(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	e.remember(a, "Quartz invoice deploy", "semantic")
	stopped := make(chan struct{})
	stop := make(chan struct{})
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		select {
		case <-r.Context().Done():
			close(stopped)
		case <-stop:
		}
	}))
	defer model.Close()
	defer close(stop)
	eng := engine.New(e.st.Pool, embed.New("openai", "fake-64", "test-key", "", model.URL, 100), nil)
	eng.SetEmbeddingQueryTimeout(500 * time.Millisecond)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	res, err := eng.Search(ctx, domain.SearchQuery{AgentID: a.id, Query: "Quartz", Mode: "hybrid", Limit: 10}, domain.DefaultTenantID)
	if err != nil || len(res.Results) == 0 {
		t.Fatalf("keyword fallback: %+v, %v", res, err)
	}
	select {
	case <-stopped:
	case <-ctx.Done():
		t.Fatal("stalled model request was not cancelled")
	}
}

func TestPartialDecompositionRetriesAfterRecovery(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	e.remember(a, "Quartz invoice deploy", "semantic")
	e.waitEmbedded(a, 1)
	healthy := fakeEmbeddings()
	defer healthy.Close()
	var calls atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 2 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		healthy.Config.Handler.ServeHTTP(w, r)
	}))
	defer model.Close()
	eng := engine.New(e.st.Pool, embed.New("openai", "fake-64", "test-key", "", model.URL, 100), nil)
	q := domain.SearchQuery{AgentID: a.id, Query: "Quartz invoice deploy and polar shipping export", Mode: "hybrid", QueryDecomposition: true, Limit: 10}
	for i, want := range []int32{2, 4, 4} {
		res, err := eng.Search(t.Context(), q, domain.DefaultTenantID)
		if err != nil || len(res.Results) == 0 {
			t.Fatalf("search %d: %+v, %v", i, res, err)
		}
		if n := calls.Load(); n != want {
			t.Fatalf("search %d: got %d total model calls, want %d", i, n, want)
		}
	}
}
