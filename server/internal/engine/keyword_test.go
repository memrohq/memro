// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Keyword search ranks with BM25: a memory with the question's rare word beats
// memories that only share its common words, and a memory with just one of the
// words is still found, in keyword-only and in hybrid search.
func TestKeywordSearchRanksRareWordsFirst(t *testing.T) {
	pool := testdb.Pool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	eng := engine.New(pool, embed.New("openai", "", "", "", "", 0), dummyIndexer{}) // no API key: hybrid falls back to keywords

	tenantID := uuid.New()
	if _, err := pool.Exec(ctx, `INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1, 'Keyword Test Tenant', NOW(), NOW())`, tenantID); err != nil {
		t.Fatalf("insert tenant: %v", err)
	}
	defer pool.Exec(ctx, `DELETE FROM tenants WHERE id = $1`, tenantID)
	agentID := "keyword-agent-" + uuid.NewString()[:8]
	if _, err := pool.Exec(ctx, `INSERT INTO agent_identities (id, tenant_id, created_at) VALUES ($1, $2, NOW())`, agentID, tenantID); err != nil {
		t.Fatalf("insert agent: %v", err)
	}
	insert := func(content string) {
		t.Helper()
		if _, err := pool.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility, created_at, document_date, entity_tags, confidence, last_accessed_at)
			VALUES ($1, $2, $3, $4, 'semantic', 'private', NOW(), NOW(), '{}', 1.0, NOW())`, uuid.New(), agentID, tenantID, content); err != nil {
			t.Fatalf("insert memory: %v", err)
		}
	}
	// "project" is in almost every memory; "kubernetes" in one, which never says "project".
	for _, c := range []string{
		"The project uses Go for the server and the project has a weekly release.",
		"Project meeting notes: the project deadline moved to Friday, project scope unchanged.",
		"We renamed the project repository and archived the old project board.",
		"The project dashboard shows project metrics for every project team.",
		"The staging cluster runs on Kubernetes since March.",
		"Lunch on Thursday is at the usual place.",
	} {
		insert(c)
	}

	// The mock embeds the otherwise unrelated lunch note as a semantic-only
	// match. A failed model call must still return the BM25 results.
	if _, err := pool.Exec(ctx, `INSERT INTO memory_embeddings (memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,tenant_id,agent_id,'fixture',2,'[1,0]' FROM memories WHERE agent_id=$1 AND content LIKE 'Lunch%'`, agentID); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Write([]byte(`{"data":[{"embedding":[1,0]}]}`))
	}))
	defer host.Close()
	for _, mode := range []string{"keyword", "hybrid"} {
		resp, err := eng.Search(ctx, domain.SearchQuery{AgentID: agentID, Query: "Which project runs on Kubernetes?", Limit: 5, Mode: mode}, tenantID)
		if err != nil {
			t.Fatalf("%s search: %v", mode, err)
		}
		if len(resp.Results) < 2 {
			t.Fatalf("%s: want the Kubernetes memory and the project memories, got %d results", mode, len(resp.Results))
		}
		if got := resp.Results[0].Content; got != "The staging cluster runs on Kubernetes since March." {
			t.Errorf("%s: the memory with the rare word should rank first, got %q", mode, got)
		}
		for _, r := range resp.Results {
			if r.Content == "Lunch on Thursday is at the usual place." {
				t.Errorf("%s: a memory with none of the words was returned", mode)
			}
		}
	}

	query := domain.SearchQuery{AgentID: agentID, Query: "Which project runs on Kubernetes?", Limit: 6, Mode: "hybrid"}
	search := func(url string) []domain.SearchResult {
		t.Helper()
		e := engine.New(pool, embed.New("openai", "fixture", "test", "", url, 8), nil)
		resp, err := e.Search(ctx, query, tenantID)
		if err != nil {
			t.Fatal(err)
		}
		return resp.Results
	}
	if results := search(host.URL); len(results) != 6 || calls.Load() != 1 {
		t.Fatalf("hybrid lost candidates: %d results, %d model calls", len(results), calls.Load())
	}
	host.Close()
	if results := search(host.URL); len(results) != 5 || results[0].Content != "The staging cluster runs on Kubernetes since March." {
		t.Fatalf("unexpected keyword fallback: %+v", results)
	}
}

// A partial index may contain only an unrelated vector. A newly saved
// keyword hit should still win a one-result tie until it has its own vector.
func TestHybridTieDuringPartialIndexing(t *testing.T) {
	f := newEvolveFixture(t)
	f.insert("Freight invoices", "semantic", time.Now(), "shop")
	f.insert("Warehouse dispatch", "semantic", time.Now(), "shop")
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Write([]byte(`{"data":[{"embedding":[1,0]}]}`))
	}))
	defer host.Close()
	eng := engine.New(f.pool, embed.New("openai", "fixture", "test", "", host.URL, 8), nil)
	for _, tc := range []struct{ vector, mode, want string }{
		{"[0,1]", "hybrid", "Warehouse dispatch"},
		{"[-1,0]", "", "Warehouse dispatch"},
		{"[0,1]", "semantic", "Freight invoices"},
		{"[1,0]", "hybrid", "Freight invoices"},
	} {
		if _, err := f.pool.Exec(f.ctx, `DELETE FROM memory_embeddings WHERE agent_id=$1`, f.agent); err != nil {
			t.Fatal(err)
		}
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,tenant_id,agent_id,'fixture',2,$2::text::vector FROM memories WHERE agent_id=$1 AND content='Freight invoices'`, f.agent, tc.vector); err != nil {
			t.Fatal(err)
		}
		for _, limit := range []int{1, 2} {
			q := domain.SearchQuery{AgentID: f.agent, ProjectID: "shop", Query: "Warehouse", Mode: tc.mode, Limit: limit}
			resp, err := eng.Search(f.ctx, q, f.tenant)
			if err != nil {
				t.Fatal(err)
			}
			if len(resp.Results) == 0 || resp.Results[0].Content != tc.want {
				t.Errorf("mode %q vector %s limit %d: want %q first, got %+v", tc.mode, tc.vector, limit, tc.want, resp.Results)
			}
			if tc.mode != "semantic" && limit == 2 && len(resp.Results) != 2 {
				t.Error("tie-breaking dropped a candidate")
			}
		}
	}
}
