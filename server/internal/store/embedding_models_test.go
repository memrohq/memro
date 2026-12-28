// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/testdb"
	"github.com/memrohq/memro/server/migrations"
)

func TestEmbeddingModelsCoexist(t *testing.T) {
	ctx := t.Context()
	db := testdb.Pool(t)
	s := New(db)
	tenant, id, agent := uuid.New(), uuid.New(), uuid.NewString()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO tenants(id,name) VALUES($1,'model storage')", tenant)
	defer db.Exec(ctx, "DELETE FROM tenants WHERE id=$1", tenant)
	exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", agent, tenant)
	exec("INSERT INTO memories(id,agent_id,tenant_id,content,memory_type,visibility,created_at) VALUES($1,$2,$3,'invoice','semantic','private',NOW())", id, agent, tenant)
	write := func(model string, n int) {
		t.Helper()
		v := make([]float32, n)
		v[n-1] = 1
		if err := s.UpsertEmbedding(ctx, id, tenant, agent, model, v); err != nil {
			t.Fatal(err)
		}
	}
	write("original", 1536)
	write("candidate", 384)
	write("candidate", 768)
	check := func(want int) {
		t.Helper()
		var count int
		if err := db.QueryRow(ctx, "SELECT count(*) FROM memory_embeddings WHERE memory_id=$1 AND ((model='original' AND vector_dims(embedding)=1536) OR (model='candidate' AND vector_dims(embedding)=768))", id).Scan(&count); err != nil || count != want {
			t.Fatalf("matched model rows %d want %d: %v", count, want, err)
		}
	}
	check(2)
	for _, model := range []string{"original", "candidate", "next"} {
		pending, err := s.MemoriesNeedingEmbedding(ctx, model, 1000)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, m := range pending {
			if m.MemoryID == id {
				found = true
			}
		}
		if found != (model == "next") {
			t.Fatalf("pending %s = %v", model, found)
		}
	}
	exec("DELETE FROM memories WHERE id=$1", id)
	check(0)
}

func TestEmbeddingMigrationKeepsExistingVector(t *testing.T) {
	ctx := t.Context()
	tx, err := testdb.Pool(t).Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	// Shadow the migrated table on this connection with its previous key.
	if _, err = tx.Exec(ctx, `CREATE TEMP TABLE memory_embeddings (
 memory_id uuid PRIMARY KEY, model text NOT NULL, embedding vector NOT NULL, created_at timestamptz NOT NULL
 ) ON COMMIT DROP;
 INSERT INTO memory_embeddings VALUES ('00000000-0000-0000-0000-000000000001','original','[1,0]','2026-01-01 00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	migration, err := migrations.FS.ReadFile("0093_embedding_models.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, string(migration)); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `INSERT INTO memory_embeddings SELECT memory_id,'candidate','[0,1]',now() FROM memory_embeddings`); err != nil {
		t.Fatal(err)
	}
	var ok bool
	if err = tx.QueryRow(ctx, `SELECT count(*)=2 AND bool_or(model='original' AND embedding='[1,0]'::vector AND created_at='2026-01-01 00:00:00Z') FROM memory_embeddings`).Scan(&ok); err != nil || !ok {
		t.Fatalf("original vector or timestamp lost: %v", err)
	}
}
