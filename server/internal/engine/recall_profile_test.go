// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Model calls stay local. The fixed delay models network latency, not inference.
func BenchmarkRecallStages(b *testing.B) {
	pool := testdb.Pool(b)
	ctx := b.Context()
	tenant, agent := uuid.New(), "profile-"+uuid.NewString()
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO tenants (id,name) VALUES ($1,'recall profile')`, []any{tenant}},
		{`INSERT INTO agent_identities (id,tenant_id) VALUES ($1,$2)`, []any{agent, tenant}},
		{`INSERT INTO memories (id,agent_id,tenant_id,content,memory_type,visibility,created_at,document_date,entity_tags,confidence,last_accessed_at)
 SELECT gen_random_uuid(),$1,$2,CASE WHEN i%4=0 THEN 'agent board working status ' ELSE 'other project notes ' END || i,
 'semantic','private',now(),now(),'{}',1,now() FROM generate_series(1,2000) i`, []any{agent, tenant}},
		{`INSERT INTO memory_embeddings (memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,tenant_id,agent_id,'fixture',1536,(ARRAY[1::real,(row_number() OVER (ORDER BY content)/2000.0)::real] || array_fill(0::real,ARRAY[1534]))::vector FROM memories WHERE agent_id=$1`, []any{agent}},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			b.Fatal(err)
		}
	}
	q := domain.SearchQuery{AgentID: agent, Query: "agent working status", Limit: 5, Mode: "hybrid"}
	b.Run("beforeAnalyze", func(b *testing.B) {
		eng := New(pool, nil, nil)
		for b.Loop() {
			if hits, err := eng.keywordHits(ctx, q, tenant, 50); err != nil || len(hits) != 50 {
				b.Fatal(len(hits), err)
			}
		}
	})
	for _, table := range []string{"memories", "memory_embeddings"} {
		if _, err := pool.Exec(ctx, "ANALYZE "+table); err != nil {
			b.Fatal(err)
		}
	}
	vec := make([]float32, 1536)
	vec[0] = 1
	payload, _ := json.Marshal(map[string]any{"data": []any{map[string]any{"embedding": vec}}})
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(50 * time.Millisecond)
		w.Write(payload)
	}))
	defer host.Close()
	newEngine := func() *Engine { return New(pool, embed.New("openai", "fixture", "test", "", host.URL, 8), nil) }
	e := newEngine()

	b.Run("keyword", func(b *testing.B) {
		for b.Loop() {
			if hits, err := e.keywordHits(ctx, q, tenant, 50); err != nil || len(hits) != 50 {
				b.Fatal(len(hits), err)
			}
		}
	})
	b.Run("vector", func(b *testing.B) {
		for b.Loop() {
			if ids, _, err := e.semanticIDs(ctx, q, tenant, vec, 50, make(map[uuid.UUID]bool)); err != nil || len(ids) != 50 {
				b.Fatal(len(ids), err)
			}
		}
	})
	b.Run("rerankWithoutInference", func(b *testing.B) {
		ids, _, err := e.semanticIDs(ctx, q, tenant, vec, 50, make(map[uuid.UUID]bool))
		if err != nil {
			b.Fatal(err)
		}
		e.SetReranker(profileScorer{})
		for b.Loop() {
			if _, _, err := e.rerank(ctx, q, tenant, ids, nil); err != nil {
				b.Fatal(err)
			}
		}
	})
	for _, stage := range []string{"embedding", "cold", "warmEmbedding", "cached"} {
		b.Run(stage, func(b *testing.B) {
			e := newEngine()
			if stage == "warmEmbedding" || stage == "cached" {
				if _, err := e.Search(ctx, q, tenant); err != nil {
					b.Fatal(err)
				}
			}
			for i := 0; b.Loop(); i++ {
				query := q
				if stage == "embedding" || stage == "cold" {
					query.Query += fmt.Sprintf(" %s%d", stage, i)
				}
				if stage == "embedding" {
					if len(e.queryEmbedding(ctx, query.Query)) != len(vec) {
						b.Fatal("embedding failed")
					}
					continue
				}
				if stage == "warmEmbedding" {
					e.Cache().InvalidateAgent(agent)
				}
				res, err := e.Search(ctx, query, tenant)
				if err != nil {
					b.Fatal(err)
				}
				if len(res.Results) != 5 {
					b.Fatal(len(res.Results))
				}
			}
		})
	}
}

type profileScorer struct{}

func (profileScorer) Score(_ context.Context, _ string, docs []string) ([]float32, error) {
	return make([]float32, len(docs)), nil
}
