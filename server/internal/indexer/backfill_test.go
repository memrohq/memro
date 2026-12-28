// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package indexer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/metrics"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestBackfillSkipsOutstandingWorkAndRetriesFailure(t *testing.T) {
	pool := testdb.Pool(t)
	ctx := t.Context()
	agent, id, tenant := uuid.NewString(), uuid.New(), domain.DefaultTenantID
	st := store.New(pool)
	if err := st.CreateIdentity(ctx, agent, nil, tenant); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(context.Background(), "DELETE FROM agent_identities WHERE id=$1", agent)
	if _, err := pool.Exec(ctx, `INSERT INTO memories (id,agent_id,tenant_id,content,memory_type,visibility,created_at,entity_tags,confidence,last_accessed_at)
		VALUES ($1,$2,$3,'example','semantic','private',NOW(),'{}',1,NOW())`, id, agent, tenant); err != nil {
		t.Fatal(err)
	}
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer model.Close()
	ix := New(st, embed.New("openai", "bge-small-en-v1.5-q8_0", "local-only", "", model.URL, 0))
	ix.Enqueue(id, agent, tenant, "example")
	check := func(want int) {
		t.Helper()
		ix.backfill(ctx)
		if got := len(ix.queue); got != want {
			t.Fatalf("backfill left %d queued jobs, want %d", got, want)
		}
	}
	check(1)
	first := <-ix.queue
	check(0)
	// A direct edit must still be accepted while the old content is in flight.
	ix.Enqueue(id, agent, tenant, "new content")
	ix.process(ctx, []task{first})
	check(1)
	edit := <-ix.queue
	if edit.content != "new content" {
		t.Fatal("edit was lost")
	}
	ix.process(ctx, []task{edit})
	check(1)
	ix.process(ctx, []task{<-ix.queue})
}

func TestFullQueueDoesNotReserveDroppedMemory(t *testing.T) {
	ix := New(nil, embed.New("openai", "fixture", "local-only", "", "http://127.0.0.1", 0))
	ix.queue = make(chan task, 1)
	first, second := task{memoryID: uuid.New()}, task{memoryID: uuid.New()}
	if !ix.enqueue(first, false) || ix.enqueue(second, false) {
		t.Fatal("expected only first task to fit")
	}
	if len(ix.pending) != 1 || ix.pending[first.memoryID] != 1 {
		t.Fatal("queue overflow retained an outstanding ID")
	}
	defer metrics.EmbeddingQueue.Sub(2)
	<-ix.queue
	if !ix.enqueue(second, true) {
		t.Fatal("dropped task was not eligible for backfill")
	}
}
