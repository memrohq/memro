// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/store"
)

func TestBypassAuditWindow(t *testing.T) {
	pool, _, _, _ := revisionFixture(t)
	ctx := t.Context()
	actor := "system:" + uuid.NewString()
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), "DELETE FROM audit_log WHERE agent_id=$1", actor) })
	run := func(reason, sql string) error {
		_, err := db.NewRLSPool(pool).Exec(db.WithRLSBypass(ctx, actor, reason), sql)
		return err
	}
	if err := run("quota", "SELECT 1/0"); err == nil {
		t.Fatal("expected rollback")
	}
	count := func(want int) {
		t.Helper()
		var n int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM audit_log WHERE agent_id=$1 AND action='rls.bypass'", actor).Scan(&n); err != nil || n != want {
			t.Fatalf("got %d audit rows, want %d: %v", n, want, err)
		}
	}
	count(0)
	start := time.Now().Unix() / 300
	errs := make(chan error, 10)
	for range 10 {
		go func() { errs <- run("quota", "SELECT 1") }()
	}
	for range 10 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	// The real clock can cross a bucket boundary during the concurrent calls.
	if time.Now().Unix()/300 != start {
		return
	}
	count(1)
	if err := run("backfill", "SELECT 1"); err != nil {
		t.Fatal(err)
	}
	count(2)
}

func TestRuntimeRLSRole(t *testing.T) {
	pool, _, _, _ := revisionFixture(t)
	ctx := t.Context()
	if err := db.CheckRuntimeRLS(ctx, pool); err == nil {
		t.Fatal("accepted bootstrap role")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	role := "runtime_" + uuid.NewString()[:8]
	if _, err = tx.Exec(ctx, "CREATE ROLE "+role+" NOLOGIN NOSUPERUSER NOBYPASSRLS"); err != nil {
		t.Skipf("need CREATEROLE for runtime fixture: %v", err)
	}
	if _, err = tx.Exec(ctx, "SET LOCAL ROLE "+role); err != nil {
		t.Fatal(err)
	}
	if err = db.CheckRuntimeRLS(ctx, tx); err != nil {
		t.Fatal(err)
	}
}

func restrictedPool(t *testing.T, admin *pgxpool.Pool) *pgxpool.Pool {
	t.Helper()
	ctx := t.Context()
	role := "reader_" + uuid.NewString()[:8]
	if _, err := admin.Exec(ctx, "CREATE ROLE "+role+" NOLOGIN NOSUPERUSER NOBYPASSRLS"); err != nil {
		t.Skipf("need CREATEROLE: %v", err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP OWNED BY "+role+"; DROP ROLE "+role); err != nil {
			t.Error(err)
		}
	})
	if _, err := admin.Exec(ctx, "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "+role+"; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "+role); err != nil {
		t.Fatal(err)
	}
	cfg := admin.Config()
	cfg.MaxConns = 1
	cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error { _, err := c.Exec(ctx, "SET ROLE "+role); return err }
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestRLSPooledScopeReset(t *testing.T) {
	admin, tenant, a, b := revisionFixture(t)
	ctx := t.Context()
	pool := restrictedPool(t, admin)
	for _, id := range []string{a, b} {
		if _, err := admin.Exec(ctx, insertMemories, tenant, id, 1); err != nil {
			t.Fatal(err)
		}
	}
	scoped := db.NewRLSPool(pool)
	var first int
	for _, id := range []string{a, "", b, "", a} {
		request := ctx
		if id != "" {
			request = db.WithRLSScope(ctx, tenant, id, nil)
		}
		var pid int
		var seen string
		if err := scoped.QueryRow(request, "SELECT pg_backend_pid(),coalesce(string_agg(agent_id,','),'') FROM memories").Scan(&pid, &seen); err != nil {
			t.Fatal(err)
		}
		if first == 0 {
			first = pid
		}
		if pid != first || seen != id {
			t.Fatalf("connection %d, owner %q, want connection %d, owner %q", pid, seen, first, id)
		}
	}
}

func TestRLSBatchInsertAtomicity(t *testing.T) {
	admin, tenant, a, _ := revisionFixture(t)
	st := store.New(restrictedPool(t, admin))
	ctx := t.Context()
	now := time.Now()
	batch := make([]*domain.Memory, 501)
	for i := range batch {
		batch[i] = &domain.Memory{ID: uuid.New(), TenantID: tenant, AgentID: a, Content: "batch memory", MemoryType: domain.Semantic, Visibility: "private", CreatedAt: now, DocumentDate: now, LastAccessedAt: now, Confidence: 1}
	}
	// The second statement must fail and roll back all 500 earlier rows.
	batch[500].ID = batch[0].ID
	if err := st.InsertMemories(ctx, batch); err == nil {
		t.Fatal("duplicate id accepted")
	}
	check := func(want int) {
		t.Helper()
		var n int
		if err := admin.QueryRow(ctx, "SELECT count(*) FROM memories WHERE tenant_id=$1 AND agent_id=$2", tenant, a).Scan(&n); err != nil || n != want {
			t.Fatalf("stored %d of %d expected rows: %v", n, want, err)
		}
	}
	check(0)
	batch[500].ID = uuid.New()
	if err := st.InsertMemories(ctx, batch); err != nil {
		t.Fatal(err)
	}
	check(len(batch))
}

func TestRLSOwnerAccountingAndImportReceipts(t *testing.T) {
	admin, tenant, owner, editor := revisionFixture(t)
	st := store.New(restrictedPool(t, admin))
	ctx := db.WithRLSScope(t.Context(), tenant, editor, &tenant)
	first, second := uuid.New(), uuid.New()
	if _, err := admin.Exec(ctx, `INSERT INTO memories (id, tenant_id, agent_id, content, memory_type, visibility,team_id)
    VALUES ($1,$3,$4,'abcd','semantic','private',$3), ($2,$3,$4,'12345678','profile','private',NULL)`, first, second, tenant, owner); err != nil {
		t.Fatal(err)
	}
	if got, err := st.CountMemories(ctx, owner, tenant); err != nil || got != 2 {
		t.Fatalf("count = %d, err = %v", got, err)
	}
	if got, err := st.AgentStoredTokens(ctx, owner, tenant); err != nil || got != 3 {
		t.Fatalf("tokens = %d, err = %v", got, err)
	}
	ids := []uuid.UUID{first, second}
	if got, err := st.ImportedMemories(t.Context(), owner, tenant, ids); err != nil || got[first] == nil || got[second] == nil {
		t.Fatalf("receipts = %v, err = %v", got, err)
	}
	if got, err := st.ImportedMemories(ctx, editor, tenant, ids); err != nil || len(got) != 0 {
		t.Fatalf("wrong owner got %d receipts, err = %v", len(got), err)
	}
}

func TestRLSBulkShareAndUndo(t *testing.T) {
	admin, tenant, owner, _ := revisionFixture(t)
	st := store.New(restrictedPool(t, admin))
	ctx := t.Context()
	user := uuid.New()
	if _, err := admin.Exec(ctx, "INSERT INTO users(id,email,tenant_id) VALUES ($1,$2,$3)", user, user.String()+"@example.com", tenant); err != nil {
		t.Fatal(err)
	}
	if err := st.AddMember(ctx, tenant, user, "member"); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, "INSERT INTO team_sharing(tenant_id,mode) VALUES ($1,'all')", tenant); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, insertMemories, tenant, owner, 1); err != nil {
		t.Fatal(err)
	}
	share := func(req store.ShareRequest) store.SharePreview {
		t.Helper()
		audit := store.AuditRecord{AgentID: owner, TenantID: tenant, Action: "team_memory.promote"}
		if req.Undo != uuid.Nil {
			audit.Action = "team_memory.unshare"
		}
		result, err := st.SharePersonalMemories(ctx, owner, tenant, user, tenant, req, audit, func(role string) bool { return role == "member" })
		if err != nil || result.Count != 1 {
			t.Fatalf("share = %+v, err = %v", result, err)
		}
		return result
	}
	preview := share(store.ShareRequest{All: true})
	confirmed := share(store.ShareRequest{All: true, Confirm: preview.Token})
	if confirmed.Batch == nil {
		t.Fatal("missing batch")
	}
	share(store.ShareRequest{Undo: *confirmed.Batch})
	var n int
	if err := admin.QueryRow(ctx, "SELECT count(*) FROM memories WHERE agent_id=$1 AND team_id IS NULL", owner).Scan(&n); err != nil || n != 1 {
		t.Fatalf("personal rows after undo = %d, err = %v", n, err)
	}
}

func TestRLSOrphanCleanupUsesFileOwner(t *testing.T) {
	admin, tenant, owner, editor := revisionFixture(t)
	st := store.New(restrictedPool(t, admin))
	ctx := db.WithRLSScope(t.Context(), tenant, editor, &tenant)
	file := store.File{ID: uuid.New(), AgentID: owner, TenantID: tenant, FileName: "private.txt", FilePath: "fixture/private.txt", FileType: "text", MimeType: "text/plain"}
	if err := st.InsertFile(ctx, &file); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, `INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility,file_id)
        VALUES (gen_random_uuid(),$1,$2,'private reference','profile','private',$3)`, tenant, owner, file.ID); err != nil {
		t.Fatal(err)
	}
	if path, err := st.DeleteOrphanFile(ctx, file.ID, owner, tenant); err != nil || path != "" {
		t.Fatalf("referenced file: %q, %v", path, err)
	}
	if _, err := admin.Exec(ctx, "DELETE FROM memories WHERE file_id=$1", file.ID); err != nil {
		t.Fatal(err)
	}
	if path, err := st.DeleteOrphanFile(ctx, file.ID, owner, tenant); err != nil || path != file.FilePath {
		t.Fatalf("orphan: %q, %v", path, err)
	}
}

func TestRLSSkills(t *testing.T) {
	admin, tenant, owner, peer := revisionFixture(t)
	st := store.New(restrictedPool(t, admin))
	ctx := t.Context()
	skill := func() *domain.Memory {
		return &domain.Memory{ID: uuid.New(), TenantID: tenant, AgentID: owner, MemoryType: domain.Semantic,
			Visibility: "private", Content: "Check the release", Confidence: 1,
			Metadata: []byte(`{"source":"memro-skill","skill":{"name":"release"}}`)}
	}
	list := func(agent string, team *domain.TeamScope, want uuid.UUID) {
		t.Helper()
		rows, err := st.ListSkills(ctx, agent, tenant, team, 10, nil)
		if err != nil || (want == uuid.Nil && len(rows) != 0) || (want != uuid.Nil && (len(rows) != 1 || rows[0].ID != want)) {
			t.Fatalf("skills for %s: got %d rows, want %v, err %v", agent, len(rows), want, err)
		}
	}
	first, next := skill(), skill()
	if err := st.SaveSkill(ctx, first, "release", 1, false); err != nil {
		t.Fatal(err)
	}
	list(owner, nil, first.ID)
	list(peer, &domain.TeamScope{ID: tenant, Mode: "all"}, uuid.Nil)
	// A failed quota check after archiving the old version must roll back.
	if err := st.SaveSkill(ctx, skill(), "release", 0, true); err != store.ErrSkillLimit {
		t.Fatalf("failed replacement: %v", err)
	}
	list(owner, nil, first.ID)
	if err := st.SaveSkill(ctx, next, "release", 1, true); err != nil {
		t.Fatal(err)
	}
	list(owner, nil, next.ID)
	if _, err := admin.Exec(ctx, "UPDATE memories SET team_id=$1 WHERE id=$2", tenant, next.ID); err != nil {
		t.Fatal(err)
	}
	list(peer, nil, uuid.Nil)
	list(peer, &domain.TeamScope{ID: uuid.New(), Mode: "all"}, uuid.Nil)
	list(peer, &domain.TeamScope{ID: tenant, Mode: "all"}, next.ID)
}

func TestRLSDuplicateReview(t *testing.T) {
	admin, tenant, owner, peer := revisionFixture(t)
	st := store.New(restrictedPool(t, admin))
	ctx := t.Context()
	old, next := uuid.New(), uuid.New()
	if _, err := admin.Exec(ctx, `WITH notes AS (
		INSERT INTO memories (id,tenant_id,agent_id,content,memory_type,visibility,created_at)
		VALUES ($1,$3,$4,'first','semantic','private',now()-interval '1 minute'),
		       ($2,$3,$4,'second','semantic','private',now())
		RETURNING id,tenant_id,agent_id)
		INSERT INTO memory_embeddings (memory_id,tenant_id,agent_id,model,dims,embedding)
		SELECT id,tenant_id,agent_id,'fixture',3,'[1,0,0]'::vector FROM notes`, old, next, tenant, owner); err != nil {
		t.Fatal(err)
	}
	if pairs, err := st.ReviewDuplicates(ctx, next, peer, tenant, "fixture"); err != nil || len(pairs) != 0 {
		t.Fatalf("peer preview: %v, %v", pairs, err)
	}
	if ok, err := st.MergeDuplicate(ctx, next, old, peer, tenant, "fixture"); err != nil || ok {
		t.Fatalf("peer merge: %v, %v", ok, err)
	}
	pairs, err := st.ReviewDuplicates(ctx, next, owner, tenant, "fixture")
	if err != nil || len(pairs) != 1 || pairs[0].Older != old || pairs[0].Newer != next {
		t.Fatalf("owner preview: %v, %v", pairs, err)
	}
	for _, want := range []bool{true, false} {
		if ok, err := st.MergeDuplicate(ctx, next, old, owner, tenant, "fixture"); err != nil || ok != want {
			t.Fatalf("merge: %v, %v, want %v", ok, err, want)
		}
	}
	var live, archived int
	if err := admin.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM memories WHERE id=$1 AND tenant_id=$3 AND agent_id=$4),
		(SELECT count(*) FROM memory_archive WHERE id=$2 AND tenant_id=$3 AND agent_id=$4)`,
		next, old, tenant, owner).Scan(&live, &archived); err != nil || live != 1 || archived != 1 {
		t.Fatalf("live=%d archived=%d err=%v", live, archived, err)
	}
}
