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
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestKeywordRecallSkipsLockedCounters(t *testing.T) {
	f := newEvolveFixture(t)
	const busy, free = "Zirconium billing policy", "Zirconium deployment window"
	f.insert(busy, "semantic", time.Now())
	f.insert(free, "semantic", time.Now())

	// Keep the writer open until after recall. A bounded lock timeout turns
	// a blocking counter update into an error instead of hanging the test.
	writer, err := f.pool.Begin(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback(context.Background())
	var id uuid.UUID
	if err := writer.QueryRow(f.ctx, `SELECT id FROM memories WHERE agent_id=$1 AND content=$2 FOR UPDATE`, f.agent, busy).Scan(&id); err != nil {
		t.Fatal(err)
	}

	cfg := f.pool.Config()
	cfg.MaxConns = 1
	cfg.MinConns = 0
	cfg.ConnConfig.RuntimeParams["lock_timeout"] = "500ms"
	reader, err := pgxpool.NewWithConfig(f.ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	q := domain.SearchQuery{AgentID: f.agent, Query: "zirconium", Mode: "keyword", Limit: 2}
	resp, err := engine.New(reader, nil, dummyIndexer{}).Search(f.ctx, q, f.tenant)
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.Results) != 2 || (resp.Results[0].MemoryID != id.String() && resp.Results[1].MemoryID != id.String()) {
		t.Fatalf("expected both results including locked memory %s, got %+v", id, resp.Results)
	}
	var skipped, counted int
	if err := writer.QueryRow(f.ctx, `SELECT access_count FROM memories WHERE id=$1`, id).Scan(&skipped); err != nil {
		t.Fatal(err)
	}
	if err := writer.QueryRow(f.ctx, `SELECT access_count FROM memories WHERE agent_id=$1 AND content=$2`, f.agent, free).Scan(&counted); err != nil {
		t.Fatal(err)
	}
	if skipped != 0 || counted != 1 {
		t.Fatalf("access counts for locked and unlocked rows = %d, %d, want 0, 1", skipped, counted)
	}
}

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

// A generic word can fill the whole shortlist before the only distinctive
// term in the question. Append the relevant note after the common ones.
func TestKeywordRareTermSurvivesCandidateLimit(t *testing.T) {
	f := newEvolveFixture(t)
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO memories
		(id,agent_id,tenant_id,content,memory_type,visibility,created_at,document_date,entity_tags,confidence,last_accessed_at,project_id)
		SELECT gen_random_uuid(),$1,$2,'Deployment log number '||i,'semantic','private',now(),now(),'{}',1,now(),'billing'
		FROM generate_series(1,6000) i`, f.agent, f.tenant); err != nil {
		t.Fatal(err)
	}
	f.insert("Zirconium is for unrelated work", "semantic", time.Now(), "other")
	const target = "Zirconium controls billing retries"
	f.insert(target, "semantic", time.Now(), "billing")
	q := domain.SearchQuery{AgentID: f.agent, ProjectID: "billing", Query: "deployment zirconium", Mode: "keyword", Limit: 10}
	resp, err := f.eng.Search(f.ctx, q, f.tenant)
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.Results) != 10 || resp.Results[0].Content != target {
		t.Fatalf("rare match missing at rank one, got %d results", len(resp.Results))
	}
	seen := map[string]bool{}
	for _, hit := range resp.Results {
		if seen[hit.Content] || hit.Content == "Zirconium is for unrelated work" {
			t.Fatalf("duplicate or out-of-scope result: %s", hit.Content)
		}
		seen[hit.Content] = true
	}

	// Historical searches compute document frequencies from visible rows.
	// An expired note must not sneak back through the reserved slots.
	at := time.Now().UTC()
	f.insert("Moonstone expired", "semantic", at.Add(-2*time.Hour), "billing")
	if _, err := f.pool.Exec(f.ctx, "UPDATE memories SET valid_until=$1 WHERE agent_id=$2 AND content='Moonstone expired'", at.Add(-time.Hour), f.agent); err != nil {
		t.Fatal(err)
	}
	const current = "Deployment uses moonstone"
	f.insert(current, "semantic", at.Add(-time.Hour), "billing")
	q.ValidAt, q.Query = &at, "deployment moonstone"
	resp, err = f.eng.Search(f.ctx, q, f.tenant)
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.Results) != 10 || resp.Results[0].Content != current {
		t.Fatalf("expected current moonstone first among ten results, got %d", len(resp.Results))
	}
	for _, hit := range resp.Results[1:] {
		if hit.Content == current || hit.Content == "Moonstone expired" {
			t.Fatalf("duplicate or expired hit: %s", hit.Content)
		}
	}

	// Superseded rows still contribute to IDF, but must not consume the
	// reservation for the only eligible match.
	const replacement = "Zincite controls billing retries"
	f.insert(replacement, "semantic", at.Add(-time.Minute), "billing")
	if _, err := f.pool.Exec(f.ctx, `WITH old AS (
 INSERT INTO memories(id,agent_id,tenant_id,content,memory_type,visibility,created_at,document_date,project_id)
 SELECT gen_random_uuid(),$1,$2,'Zincite archived '||i,'semantic','private',$3,$3,'billing'
 FROM generate_series(1,300) i RETURNING id)
 INSERT INTO memory_relations(id,tenant_id,source_memory_id,target_memory_id,relation_type,created_by)
 SELECT gen_random_uuid(),$2,m.id,old.id,'updates',$1 FROM old CROSS JOIN memories m
 WHERE m.agent_id=$1 AND m.content=$4`, f.agent, f.tenant, at.Add(-time.Hour), replacement); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(f.ctx, "ANALYZE memories; ANALYZE memory_relations"); err != nil {
		t.Fatal(err)
	}
	q.Query, q.ResolveContradictions = "current deployment zincite", true
	resp, err = f.eng.Search(f.ctx, q, f.tenant)
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.Results) != 10 || resp.Results[0].Content != replacement {
		t.Fatalf("expected current zincite first, got %d results", len(resp.Results))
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
