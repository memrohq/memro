// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/migrations"
)

func TestReasonAfterUnshare(t *testing.T) {
	admin, tenant, reader, writer := revisionFixture(t)
	pool := restrictedPool(t, admin)
	st := store.New(pool)
	ctx := t.Context()
	a, b, batch, user := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	if _, err := admin.Exec(ctx, "INSERT INTO users(id,email,tenant_id) VALUES ($1,$2,$3)", user, user.String()+"@example.com", tenant); err != nil {
		t.Fatal(err)
	}
	if err := st.AddMember(ctx, tenant, user, "member"); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility,team_id,team_share_batch)
		VALUES ($1,$3,$4,'Zirconium checkout policy','semantic','private',$3,NULL),
		       ($2,$3,$5,'Zirconium release rationale','semantic','private',$3,$6)`, a, b, tenant, reader, writer, batch); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `INSERT INTO memory_relations(id,tenant_id,source_memory_id,target_memory_id,relation_type,confidence,created_by)
		VALUES (gen_random_uuid(),$1,$2,$3,'associated',0.375,$4)`, tenant, a, b, reader); err != nil {
		t.Fatal(err)
	}

	scoped := db.NewRLSPool(pool)
	readerCtx := db.WithRLSScope(ctx, tenant, reader, &tenant)
	visible := func(want int) {
		t.Helper()
		var count int
		if err := scoped.QueryRow(readerCtx, "SELECT count(*) FROM memories WHERE id IN ($1,$2)", a, b).Scan(&count); err != nil || count != want {
			t.Fatalf("reader sees %d notes, want %d: %v", count, want, err)
		}
	}
	visible(2)
	out, err := st.SharePersonalMemories(ctx, writer, tenant, user, tenant, store.ShareRequest{Undo: batch},
		store.AuditRecord{AgentID: writer, TenantID: tenant, Action: "team_memory.unshare"}, func(role string) bool { return role == "member" })
	if err != nil || out.Count != 1 {
		t.Fatalf("undo: %+v %v", out, err)
	}
	visible(1)
	// The edge still exists. A reader may traverse it only with both endpoints.
	for _, ids := range [][]uuid.UUID{{a, b}, {a}, {b}} {
		edges, err := st.RelationsTouching(ctx, ids)
		if err != nil || len(edges) != len(ids)-1 {
			t.Errorf("edges for %d visible endpoints: got %d, %v", len(ids), len(edges), err)
		}
	}
	got, err := engine.New(pool, nil, nil).Reason(readerCtx, reader, tenant, "why zirconium checkout policy", "")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got.BasedOn, []uuid.UUID{a}) || len(got.Paths) != 1 || !slices.Equal(got.Paths[0], []uuid.UUID{a}) || got.Confidence == 0.375 {
		t.Fatalf("expected only the visible source and its direct score, got %+v", got)
	}
}

func TestArchiveVisibility(t *testing.T) {
	admin, tenant, owner, peer := revisionFixture(t)
	ctx := t.Context()
	pool := restrictedPool(t, admin)
	st := store.New(pool)
	var id uuid.UUID
	if err := admin.QueryRow(ctx, insertMemories+" RETURNING id", tenant, owner, 1).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if row, _, err := st.ArchiveMemory(ctx, id, owner, tenant, owner, "test"); err != nil || row == nil {
		t.Fatalf("archive: %s, %v", row, err)
	}
	scoped := db.NewRLSPool(pool)
	check := func(request context.Context, want int) {
		t.Helper()
		var n int
		if err := scoped.QueryRow(request, "SELECT count(memory) FROM memory_archive WHERE id=$1", id).Scan(&n); err != nil || n != want {
			t.Errorf("archive rows = %d, want %d: %v", n, want, err)
		}
	}
	peerCtx := db.WithRLSScope(ctx, tenant, peer, &tenant)
	check(peerCtx, 0)
	check(db.WithRLSScope(ctx, uuid.New(), owner, nil), 0)
	check(db.WithRLSScope(ctx, tenant, owner, nil), 1)
	check(ctx, 0) // Same pooled connection, after a scoped read.
	if tag, err := scoped.Exec(peerCtx, "UPDATE memory_archive SET reason='changed' WHERE id=$1", id); err != nil || tag.RowsAffected() != 0 {
		t.Errorf("peer update: %v, %v", tag, err)
	}
	var denied *pgconn.PgError
	if _, err := scoped.Exec(peerCtx, `INSERT INTO memory_archive (id, tenant_id, agent_id, memory)
		VALUES (gen_random_uuid(), $1, $2, '{}')`, tenant, owner); !errors.As(err, &denied) || denied.Code != "42501" {
		t.Errorf("expected RLS to reject an archive for another owner, got %v", err)
	}
	if _, archived, err := st.MemoryHistory(ctx, id, owner, tenant); err != nil || !archived {
		t.Errorf("owner history: archived=%v, %v", archived, err)
	}
	found, err := st.ImportedMemories(ctx, owner, tenant, []uuid.UUID{id})
	if err != nil || found[id] == nil || found[id].ID != id || found[id].Content != "" {
		t.Errorf("expected an ID-only import receipt: %v, %v", found, err)
	}
	if m, err := st.RestoreMemory(ctx, id, owner, tenant); err != nil || m == nil || m.Content != "memory 1" {
		t.Fatalf("owner restore: %+v, %v", m, err)
	}
}

func TestArchiveOwnerCollision(t *testing.T) {
	admin, tenant, owner, peer := revisionFixture(t)
	_, other, _, _ := revisionFixture(t)
	ctx := t.Context()
	// Exercise the upsert predicate independently of the runtime role's RLS.
	st := store.New(admin)
	for _, tc := range []struct {
		name    string
		tenant  uuid.UUID
		agent   string
		replace bool
	}{
		{"different agent", tenant, peer, false},
		{"different tenant", other, owner, false},
		{"same owner", tenant, owner, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var id uuid.UUID
			if err := admin.QueryRow(ctx, insertMemories+" RETURNING id", tenant, owner, 1).Scan(&id); err != nil {
				t.Fatal(err)
			}
			if _, err := admin.Exec(ctx, `INSERT INTO memory_archive (id,tenant_id,agent_id,memory)
				VALUES ($1,$2,$3,'{"content":"original"}')`, id, tc.tenant, tc.agent); err != nil {
				t.Fatal(err)
			}
			row, _, err := st.ArchiveMemory(ctx, id, owner, tenant, owner, "test")
			if err != nil || (row != nil) != tc.replace {
				t.Errorf("archive returned a row=%v, want %v: %v", row != nil, tc.replace, err)
			}
			var live bool
			var content string
			if err := admin.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM memories WHERE id=$1), memory->>'content'
				FROM memory_archive WHERE id=$1 AND tenant_id=$2 AND agent_id=$3`, id, tc.tenant, tc.agent).Scan(&live, &content); err != nil {
				t.Fatal(err)
			}
			want := "original"
			if tc.replace {
				want = "memory 1"
			}
			if live == tc.replace || content != want {
				t.Errorf("live=%v, archive=%q, want live=%v, archive=%q", live, content, !tc.replace, want)
			}
		})
	}
}

func TestCurrentVersionVisibility(t *testing.T) {
	admin, tenant, a, b := revisionFixture(t)
	_, other, c, _ := revisionFixture(t)
	ctx := t.Context()
	insert := func(tenant uuid.UUID, agent string) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := admin.QueryRow(ctx, insertMemories+" RETURNING id", tenant, agent, 1).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	first, second, third := insert(tenant, a), insert(tenant, b), insert(other, c)
	scoped := db.NewRLSPool(restrictedPool(t, admin))
	check := func(request context.Context, want ...uuid.UUID) {
		t.Helper()
		var ids []uuid.UUID
		if err := scoped.QueryRow(request, `SELECT array_agg(current_memory_id) FROM memory_current_version
			WHERE current_memory_id IN ($1,$2,$3)`, first, second, third).Scan(&ids); err != nil || !slices.Equal(ids, want) {
			t.Errorf("version IDs = %v, want %v: %v", ids, want, err)
		}
	}
	check(db.WithRLSScope(ctx, tenant, a, nil), first)
	check(db.WithRLSScope(ctx, tenant, b, nil), second)
	check(db.WithRLSScope(ctx, other, c, nil), third)
	check(ctx)
}

func TestMemoryVisibilityMigrationReplay(t *testing.T) {
	admin, tenant, owner, _ := revisionFixture(t)
	ctx := t.Context()
	body, err := migrations.FS.ReadFile("0104_memory_visibility.sql")
	if err != nil {
		t.Fatal(err)
	}
	tx, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	id := uuid.New()
	if _, err := tx.Exec(ctx, `INSERT INTO memory_archive (id,tenant_id,agent_id,memory)
		VALUES ($1,$2,$3,'{"content":"preserve"}')`, id, tenant, owner); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := tx.Exec(ctx, string(body)); err != nil {
			t.Fatal(err)
		}
	}
	var intact bool
	if err := tx.QueryRow(ctx, `SELECT relrowsecurity AND relforcerowsecurity
		AND EXISTS (SELECT 1 FROM memory_archive WHERE id=$1 AND memory->>'content'='preserve')
		FROM pg_class WHERE oid='memory_archive'::regclass`, id).Scan(&intact); err != nil || !intact {
		t.Fatalf("archive row or RLS missing after migration replay: %v", err)
	}
}
