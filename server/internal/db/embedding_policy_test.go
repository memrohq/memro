// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db_test

import (
	"os"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/db"
)

func TestEmbeddingPolicyEquivalence(t *testing.T) {
	admin, tenant, owner, peer := revisionFixture(t)
	_, other, outsider, _ := revisionFixture(t)
	ctx := t.Context()
	team, wrongTeam := uuid.New(), uuid.New()
	var ids []uuid.UUID
	for _, row := range []struct {
		tenant             uuid.UUID
		agent, label, kind string
		team               *uuid.UUID
	}{
		{tenant, owner, "own", "semantic", nil},
		{tenant, peer, "shared", "semantic", &team},
		{tenant, peer, "profile", "profile", &team},
		{tenant, peer, "private", "semantic", nil},
		{other, outsider, "outside", "semantic", nil},
	} {
		id := uuid.New()
		ids = append(ids, id)
		_, err := admin.Exec(ctx, `WITH added AS (
 INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,team_id,visibility)
 VALUES ($1,$2,$3,$4,$5,$6,'private') RETURNING id,tenant_id,agent_id)
 INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,tenant_id,agent_id,$4,2,'[1,2]' FROM added`, id, row.tenant, row.agent, row.label, row.kind, row.team)
		if err != nil {
			t.Fatal(err)
		}
	}
	const query = `SELECT pg_backend_pid(),COALESCE(string_agg(model,',' ORDER BY model),'')
 FROM memory_embeddings WHERE memory_id=ANY($1)`
	cases := []struct {
		name   string
		tenant uuid.UUID
		agent  string
		team   *uuid.UUID
		want   string
	}{
		{"unscoped", uuid.Nil, "", nil, ""},
		{"owner", tenant, owner, nil, "own"},
		{"team", tenant, owner, &team, "own,shared"},
		{"other team", tenant, owner, &wrongTeam, "own"},
		{"owner after team", tenant, owner, nil, "own"},
		{"profile owner", tenant, peer, &team, "private,profile,shared"},
		{"other tenant", other, outsider, nil, "outside"},
		{"wrong tenant", other, owner, nil, ""},
		{"bypass", uuid.Nil, "", nil, "outside,own,private,profile,shared"},
		{"after bypass", uuid.Nil, "", nil, ""},
	}
	// Exercise a candidate read expression only in a rolled-back transaction.
	tx, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	role := "policy_reader_" + uuid.NewString()[:8]
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE ROLE " + role + " NOLOGIN; GRANT SELECT ON memories,memory_embeddings TO " + role)
	var check string
	for _, file := range []string{"installed", "embedding_read_candidate", "embedding_scope_once"} {
		exec("SAVEPOINT policy")
		if file != "installed" {
			patch, err := os.ReadFile("../testdb/testdata/" + file + ".sql")
			if err != nil {
				t.Fatal(err)
			}
			exec(string(patch))
		}
		var expr string
		if err := tx.QueryRow(ctx, `SELECT string_agg(pg_get_expr(polwithcheck,polrelid), ';' ORDER BY polname)
   FROM pg_policy WHERE (polrelid='memory_embeddings'::regclass AND polname='memro_embedding_scope')
   OR (polrelid='memories'::regclass AND polname='memro_memory_scope')`).Scan(&expr); err != nil {
			t.Fatal(err)
		}
		if check != "" && expr != check {
			t.Fatal("memory or embedding write check changed")
		}
		check = expr
		for _, tc := range cases {
			exec("SAVEPOINT scope")
			exec("SET LOCAL ROLE " + role)
			if tc.name == "bypass" {
				exec("SET LOCAL memro.rls_bypass='on'")
			}
			if tc.agent != "" {
				exec("SELECT set_config('memro.agent_id',$1,true),set_config('memro.tenant_id',$2,true)", tc.agent, tc.tenant.String())
			}
			if tc.team != nil {
				exec("SELECT set_config('memro.team_id',$1,true)", tc.team.String())
			}
			var pid int
			var got string
			if err := tx.QueryRow(ctx, query, ids).Scan(&pid, &got); err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("%s %s: got %q want %q", file, tc.name, got, tc.want)
			}
			if err := tx.QueryRow(ctx, "SELECT COALESCE(string_agg(content,',' ORDER BY content),'') FROM memories WHERE id=ANY($1)", ids).Scan(&got); err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("%s %s memories: got %q want %q", file, tc.name, got, tc.want)
			}
			exec("ROLLBACK TO scope; RELEASE scope")
		}
		exec("ROLLBACK TO policy; RELEASE policy")
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	// Use the installed policy and the actual scoped adapter across separate
	// requests on one physical connection, including after an audited bypass.
	scoped := db.NewRLSPool(restrictedPool(t, admin))
	var first int
	for _, tc := range cases {
		req := ctx
		if tc.name == "bypass" {
			req = db.WithRLSBypass(ctx, "system:test", "embedding visibility test")
		} else if tc.agent != "" {
			req = db.WithRLSScope(ctx, tc.tenant, tc.agent, tc.team)
		}
		var pid int
		var got string
		if err := scoped.QueryRow(req, query, ids).Scan(&pid, &got); err != nil {
			t.Fatal(err)
		}
		if first == 0 {
			first = pid
		}
		if first != pid || got != tc.want {
			t.Fatalf("%s: backend %d got %q, want backend %d %q", tc.name, pid, got, first, tc.want)
		}
	}
}
