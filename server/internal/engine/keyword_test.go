package engine_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/migrations"
)

// Keyword search ranks with BM25: a memory with the question's rare word beats
// memories that only share its common words, and a memory with just one of the
// words is still found, in keyword-only and in hybrid search.
func TestKeywordSearchRanksRareWordsFirst(t *testing.T) {
	url := os.Getenv("MEMRO_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("MEMRO_TEST_DATABASE_URL not set; skipping keyword search test")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	pool, err := db.Open(ctx, url, 5, 1)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	defer pool.Close()
	if err := db.Migrate(ctx, pool, migrations.FS); err != nil {
		t.Fatalf("migrate: %v", err)
	}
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
}
