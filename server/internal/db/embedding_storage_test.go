// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db_test

import (
	"testing"

	"github.com/memrohq/memro/server/migrations"
)

func TestEmbeddingStorage(t *testing.T) {
	pool, tenant, agent, _ := revisionFixture(t)
	ctx := t.Context()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	check := func(want string) {
		t.Helper()
		var target string
		if err := tx.QueryRow(ctx, `SELECT COALESCE((SELECT option_value FROM pg_options_to_table(reloptions)
 WHERE option_name='toast_tuple_target'),'default') FROM pg_class WHERE oid='memory_embeddings'::regclass`).Scan(&target); err != nil {
			t.Fatal(err)
		}
		if target != want {
			t.Fatalf("toast_tuple_target=%s, want %s", target, want)
		}
	}
	var blockSize int
	if err := tx.QueryRow(ctx, "SELECT current_setting('block_size')::int").Scan(&blockSize); err != nil {
		t.Fatal(err)
	}
	if blockSize != 8192 {
		check("default")
		return
	}
	check("3000")
	migration, err := migrations.FS.ReadFile("0096_embedding_storage.sql")
	if err != nil {
		t.Fatal(err)
	}
	// Exercise an upgrade with a pre-existing vector, not just a fresh install.
	exec("ALTER TABLE memory_embeddings RESET (toast_tuple_target)")
	exec(insertMemories, tenant, agent, 1)
	exec(`INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,tenant_id,agent_id,'fixture',512,ARRAY(SELECT random()::real FROM generate_series(1,512))::vector
 FROM memories WHERE tenant_id=$1 AND agent_id=$2`, tenant, agent)
	snapshot := func() string {
		t.Helper()
		var v string
		if err := tx.QueryRow(ctx, `SELECT pg_relation_filenode(tableoid)::text||':'||ctid::text||':'||embedding::text
 FROM memory_embeddings WHERE tenant_id=$1 AND agent_id=$2`, tenant, agent).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	before := snapshot()
	exec(string(migration))
	check("3000")
	if snapshot() != before {
		t.Fatal("storage migration rewrote the existing vector")
	}
	exec("ALTER TABLE memory_embeddings SET (toast_tuple_target=2500)")
	exec(string(migration))
	check("2500")
}
