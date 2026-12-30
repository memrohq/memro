// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package indexer_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/indexer"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestLocalBackfillBoundsWorkPerBatch(t *testing.T) {
	pool := testdb.Pool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	agent := uuid.NewString()
	st := store.New(pool)
	if err := st.CreateIdentity(ctx, agent, nil, domain.DefaultTenantID); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(context.Background(), "DELETE FROM agent_identities WHERE id=$1", agent)
	for i := range 4 {
		content := strings.Repeat(string(rune('a'+i)), 6000)
		if _, err := pool.Exec(ctx, `INSERT INTO memories (id,agent_id,tenant_id,content,memory_type,visibility,created_at,entity_tags,confidence,last_accessed_at)
 VALUES ($1,$2,$3,$4,'semantic','private',NOW(),'{}',1,NOW())`, uuid.New(), agent, domain.DefaultTenantID, content); err != nil {
			t.Fatal(err)
		}
	}
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Input []string }
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		if n := len(strings.Join(req.Input, "")); n > 8192 {
			t.Errorf("CPU request has %d bytes", n)
		}
		var data []map[string]any
		for i := range req.Input {
			data = append(data, map[string]any{"index": i, "embedding": []float32{1, 0}})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": data})
	}))
	defer model.Close()
	ix := indexer.New(st, embed.New("openai", "bge-small-en-v1.5-q8_0", "local-only", "", model.URL, 0))
	indexed := make(chan struct{}, 4)
	ix.OnIndexed = func(id string) {
		if id == agent {
			select {
			case indexed <- struct{}{}:
			case <-ctx.Done():
			}
		}
	}
	done := make(chan struct{})
	go func() { defer close(done); ix.Run(ctx) }()
	defer func() { cancel(); <-done }()
	for {
		select {
		case <-ctx.Done():
			t.Fatal("backfill did not complete")
		case <-indexed:
		}
		var count int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM memory_embeddings WHERE agent_id=$1", agent).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count == 4 {
			return
		}
	}
}
