// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/testdb"
)

func embeddingFixture(t *testing.T) (*Store, uuid.UUID, string, uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	s := New(testdb.Pool(t))
	tenant, agent, id := uuid.New(), uuid.NewString(), uuid.New()
	if _, err := s.Pool.Exec(ctx, "INSERT INTO tenants(id,name) VALUES($1,'embedding order')", tenant); err != nil {
		t.Fatal(err)
	}
	if err := s.CreateIdentity(ctx, agent, nil, tenant); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool.Exec(ctx, `INSERT INTO memories(id,agent_id,tenant_id,content,memory_type,visibility) VALUES($1,$2,$3,'example','semantic','private')`, id, agent, tenant); err != nil {
		t.Fatal(err)
	}

	return s, tenant, agent, id
}

func TestEmbeddingOwnerAndRevision(t *testing.T) {
	s, tenant, agent, id := embeddingFixture(t)
	ctx := t.Context()
	revision := func() uuid.UUID {
		t.Helper()
		var rev uuid.UUID
		if err := s.Pool.QueryRow(ctx, "SELECT memory_revision FROM agent_identities WHERE id=$1", agent).Scan(&rev); err != nil {
			t.Fatal(err)
		}
		return rev
	}
	before := revision()
	for _, model := range []string{"first", "replacement"} {
		if err := s.UpsertEmbedding(ctx, id, tenant, agent, model, []float32{1, 2}); err != nil {
			t.Fatal(err)
		}
		after := revision()
		if before == after {
			t.Fatalf("revision unchanged after %s", model)
		}
		before = after
	}
	for _, wrong := range []struct {
		tenant uuid.UUID
		agent  string
	}{{uuid.New(), agent}, {tenant, "other"}} {
		if err := s.UpsertEmbedding(ctx, id, wrong.tenant, wrong.agent, "mismatched", []float32{3, 4}); err != nil {
			t.Fatal(err)
		}
	}
	var got string
	if err := s.Pool.QueryRow(ctx, `SELECT model FROM memory_embeddings
        WHERE memory_id=$1 AND model='replacement'
          AND NOT EXISTS (SELECT 1 FROM memory_embeddings WHERE memory_id=$1 AND model='mismatched')`, id).Scan(&got); err != nil || got != "replacement" || revision() != before {
		t.Fatalf("model=%q err=%v", got, err)
	}
}

// Deleting an identity holds its row before cascading to memories. A worker
// that already wrote the vector would now hold the memory FK while waiting
// on the same identity in memro_touch_memory_owners.
func TestEmbeddingDuringIdentityDeletion(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	s, tenant, agent, id := embeddingFixture(t)
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	if _, err := tx.Exec(ctx, "SELECT id FROM agent_identities WHERE id=$1 FOR UPDATE", agent); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.UpsertEmbedding(ctx, id, tenant, agent, "fixture", []float32{1, 2}) }()
	// Confirm the actual lock wait, independent of scheduler speed.
	for {
		var blocked bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))`).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("worker unexpectedly finished before delete: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(5 * time.Millisecond):
		}
	}
	if _, err := tx.Exec(ctx, "DELETE FROM agent_identities WHERE id=$1", agent); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var remains bool
	if err := s.Pool.QueryRow(ctx, "SELECT EXISTS(SELECT FROM memory_embeddings WHERE memory_id=$1)", id).Scan(&remains); err != nil || remains {
		t.Fatalf("embedding remains=%v err=%v", remains, err)
	}
}
