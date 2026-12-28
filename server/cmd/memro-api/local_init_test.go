// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Run(m, "localinit")) }

func TestLocalKeyInput(t *testing.T) {
	key, _, _, err := auth.NewAPIKey()
	if err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{"", "memro_sk_short", key + "\n" + key, key + "extra", "other_key" + key[9:], key[:51] + "!"} {
		if _, err := readLocalKey(strings.NewReader(input)); err == nil || strings.Contains(err.Error(), key) {
			t.Fatal("bad input accepted or secret disclosed")
		}
	}
	if got, err := readLocalKey(strings.NewReader(key + "\n")); err != nil || got != key {
		t.Fatal("valid key rejected")
	}
}

func TestLocalInit(t *testing.T) {
	pool := testdb.Pool(t)
	ctx := t.Context()
	st := store.New(pool)
	key, _, hash, err := auth.NewAPIKey()
	if err != nil {
		t.Fatal(err)
	}
	other, _, _, err := auth.NewAPIKey()
	if err != nil {
		t.Fatal(err)
	}
	// A pre-existing SDK identity alone is enough to refuse provisioning.
	pub, _, err := auth.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	if err := st.CreateIdentity(ctx, pub, nil, domain.DefaultTenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := initLocal(ctx, pool, key); !errors.Is(err, errLocalOccupied) {
		t.Fatalf("existing identity: %v", err)
	}
	if _, err := pool.Exec(ctx, "DELETE FROM agent_identities WHERE id=$1", pub); err != nil {
		t.Fatal(err)
	}
	type result struct {
		id  string
		err error
	}
	results := make(chan result, 4)
	for range cap(results) {
		go func() { id, err := initLocal(ctx, pool, key); results <- result{id, err} }()
	}
	var id string
	for range cap(results) {
		r := <-results
		if r.err != nil || r.id == "" || (id != "" && r.id != id) {
			t.Fatalf("concurrent bootstrap: %+v", r)
		}
		id = r.id
	}
	agent, keyID, tenant, team, err := st.AgentForAPIKey(ctx, hash)
	if err != nil || agent == nil || agent.UserID == nil || agent.ID != id || keyID == uuid.Nil || tenant != domain.DefaultTenantID || team != nil {
		t.Fatalf("local key lookup failed: %v", err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), "DELETE FROM users WHERE id=$1", *agent.UserID) })
	if _, err := initLocal(ctx, pool, other); !errors.Is(err, errLocalOccupied) {
		t.Fatalf("replacement key: %v", err)
	}
	if ok, err := st.RevokeAPIKey(ctx, keyID, id); !ok || err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if _, err := initLocal(ctx, pool, key); !errors.Is(err, errLocalOccupied) {
		t.Fatalf("revoked key: %v", err)
	}
	var count int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM api_keys").Scan(&count); err != nil || count != 1 {
		t.Fatalf("keys: %d %v", count, err)
	}
}
