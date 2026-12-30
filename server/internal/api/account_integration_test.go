// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/memrohq/memro/server/internal/api"
	"github.com/memrohq/memro/server/internal/store"
)

type accountGuard struct {
	reason string
	err    error
}

func (g *accountGuard) BlockDeletion(context.Context, uuid.UUID) (string, error) {
	return g.reason, g.err
}

// People delete their own account: a session and their email are needed, and
// nothing of theirs is left, while everyone else's data stays.
func TestDeleteAccount(t *testing.T) {
	guard := &accountGuard{}
	e := setup(t, func(d *api.Deps) { d.AccountGuard = guard })
	ctx := context.Background()
	me, other := e.person(""), e.person("")
	agents, err := e.st.UserAgents(ctx, me.user)
	if err != nil || len(agents) != 1 {
		t.Fatalf("agents = %v %v", agents, err)
	}
	mine, theirs := "user:"+me.user.String(), "user:"+other.user.String()
	for scope, p := range map[string]teammate{mine: me, theirs: other} {
		code, body := e.do(nil, "", "POST", "/memory", j(map[string]string{"content": "secret of " + p.email}), bearer(p.session))
		e.must(200, code, body, "remember")
		code, body = e.do(nil, "", "POST", "/devices", j(map[string]string{"token": "phone-" + p.email, "platform": "android"}), bearer(p.session))
		e.must(204, code, body, "register phone")
		if _, err := e.st.Pool.Exec(ctx, `INSERT INTO coordination_settings (scope_key) VALUES ($1) ON CONFLICT DO NOTHING`, scope); err != nil {
			t.Fatal(err)
		}
	}
	// Access they gave a teammate in someone else's project outlives them.
	team, owner := e.newTeam()
	repo := strings.Repeat("a", 64)
	if _, err := e.st.Pool.Exec(ctx, `INSERT INTO coordination_projects (tenant_id, repo_id, canonical_repo, owner_user_id) VALUES ($1, $3, 'shop', $2)`, team, owner.user, repo); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool.Exec(ctx, `INSERT INTO coordination_project_members (tenant_id, repo_id, user_id, granted_by) VALUES ($1, $4, $2, $3)`, team, other.user, me.user, repo); err != nil {
		t.Fatal(err)
	}
	key := e.personalKey(me)
	confirm := j(map[string]string{"confirm": " " + strings.ToUpper(me.email) + " "})

	code, body := e.do(nil, "", "DELETE", "/account", confirm, bearer(key))
	e.must(403, code, body, "delete with an API key")
	code, body = e.do(nil, "", "DELETE", "/account", nil, bearer(me.session))
	e.must(400, code, body, "delete without confirming")
	code, body = e.do(nil, "", "DELETE", "/account", j(map[string]string{"confirm": other.email}), bearer(me.session))
	e.must(400, code, body, "delete with another email")
	guard.reason = "Cancel your subscription first."
	code, body = e.do(nil, "", "DELETE", "/account", confirm, bearer(me.session))
	e.must(409, code, body, "delete with a live subscription")
	if !strings.Contains(string(body), guard.reason) {
		t.Fatalf("guard's reason not shown: %s", body)
	}
	guard.reason, guard.err = "", errors.New("billing is down")
	code, body = e.do(nil, "", "DELETE", "/account", confirm, bearer(me.session))
	e.must(500, code, body, "delete when the guard fails")
	guard.err = nil
	code, body = e.do(nil, "", "GET", "/auth/whoami", nil, bearer(me.session))
	e.must(200, code, body, "still there after refusals")

	code, body = e.do(nil, "", "DELETE", "/account", confirm, bearer(me.session))
	e.must(204, code, body, "delete")
	code, body = e.do(nil, "", "GET", "/auth/whoami", nil, bearer(me.session))
	e.must(401, code, body, "session after deletion")
	code, body = e.do(nil, "", "GET", "/auth/whoami", nil, bearer(key))
	e.must(401, code, body, "API key after deletion")

	count := func(q string, arg any) (n int) {
		t.Helper()
		if err := e.st.Pool.QueryRow(ctx, q, arg).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	for q, arg := range map[string]any{
		`SELECT count(*) FROM users WHERE id = $1`:                            me.user,
		`SELECT count(*) FROM agent_identities WHERE id = $1`:                 agents[0],
		`SELECT count(*) FROM memories WHERE agent_id = $1`:                   agents[0],
		`SELECT count(*) FROM push_devices WHERE scope_key = $1`:              mine,
		`SELECT count(*) FROM coordination_settings WHERE scope_key = $1`:     mine,
		`SELECT count(*) FROM audit_log WHERE resource_id ILIKE '%'||$1||'%'`: me.email,
	} {
		if n := count(q, arg); n != 0 {
			t.Errorf("%d left: %s", n, q)
		}
	}
	for _, table := range []string{"push_devices", "coordination_settings"} {
		if n := count(`SELECT count(*) FROM `+table+` WHERE scope_key = $1`, theirs); n != 1 {
			t.Errorf("someone else's %s = %d, want 1", table, n)
		}
	}
	if n := count(`SELECT count(*) FROM coordination_project_members WHERE user_id = $1 AND granted_by IS NULL`, other.user); n != 1 {
		t.Errorf("teammate's project access = %d, want 1", n)
	}
	code, body = e.do(nil, "", "GET", "/auth/whoami", nil, bearer(other.session))
	e.must(200, code, body, "someone else's session")
}

// An organisation is never left without an owner, and staff rights go first.
func TestDeleteAccountRefusals(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	confirm := func(p teammate) []byte { return j(map[string]string{"confirm": p.email}) }
	code, body := e.do(nil, "", "DELETE", "/account", confirm(owner), bearer(owner.session))
	e.must(409, code, body, "the only owner deletes their account")
	if !strings.Contains(string(body), "Shop team") {
		t.Fatalf("message doesn't name the organisation: %s", body)
	}
	e.person("owner", team)
	code, body = e.do(nil, "", "DELETE", "/account", confirm(owner), bearer(owner.session))
	e.must(204, code, body, "one of two owners deletes their account")

	staff := e.person("")
	e.makePlatformAdmin(staff.session)
	code, body = e.do(nil, "", "DELETE", "/account", confirm(staff), bearer(staff.session))
	e.must(409, code, body, "staff delete their account")
}

// Deleting an account clears every table keyed by scope, also ones added later.
func TestScopedTablesAreComplete(t *testing.T) {
	e := setup(t)
	rows, err := e.st.Pool.Query(context.Background(), `SELECT c.table_name FROM information_schema.columns c
		JOIN information_schema.tables t USING (table_schema, table_name)
		WHERE c.table_schema = 'public' AND c.column_name = 'scope_key' AND t.table_type = 'BASE TABLE'`)
	if err != nil {
		t.Fatal(err)
	}
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	for _, table := range tables {
		if !slices.Contains(store.ScopedTables, table) {
			t.Errorf("%s has a scope_key but isn't in store.ScopedTables, so deleting an account leaves its rows", table)
		}
	}
}
