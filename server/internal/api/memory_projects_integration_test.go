// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
)

// ADR 0044 step 8: the backfill assigns a project only when certain, and a
// dry run writes nothing.
func TestBackfillMemoryProjects(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	a, session := e.dashboardSession(fmt.Sprintf("backfill-%d@example.com", time.Now().UnixNano()))
	_, admin := e.dashboardSession(fmt.Sprintf("backfill-admin-%d@example.com", time.Now().UnixNano()))
	e.makePlatformAdmin(admin)

	id := func(repo string) string { s := sha256.Sum256([]byte(repo)); return hex.EncodeToString(s[:]) }
	memro, bainup := id("github.com/memrohq/memro"), id("github.com/acme/bainup")
	var user, tenant string
	if err := e.st.Pool.QueryRow(ctx, `SELECT user_id::text, tenant_id::text FROM agent_identities WHERE id = $1`, a.id).Scan(&user, &tenant); err != nil {
		t.Fatal(err)
	}
	legacy := id("github.com/acme/legacy")
	for _, p := range []struct {
		id, repo string
		names    []string
	}{{memro, "github.com/memrohq/memro", nil}, {bainup, "github.com/acme/bainup", nil}, {legacy, "github.com/acme/legacy", []string{"oldshop"}}} {
		if _, err := e.st.Pool.Exec(ctx, `INSERT INTO coordination_projects (tenant_id, repo_id, canonical_repo, alias_names, owner_user_id) VALUES ($1, $2, $3, $4, $5)`, tenant, p.id, p.repo, append([]string{}, p.names...), user); err != nil {
			t.Fatal(err)
		}
	}
	// The same person's project in another organisation never claims this one's memories.
	otherTenant := uuid.New()
	if _, err := e.st.Pool.Exec(ctx, `INSERT INTO tenants (id, name) VALUES ($1, 'other org')`, otherTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool.Exec(ctx, `INSERT INTO coordination_projects (tenant_id, repo_id, canonical_repo, owner_user_id) VALUES ($1, $2, 'github.com/acme/elsewhere', $3)`, otherTenant, id("github.com/acme/elsewhere"), user); err != nil {
		t.Fatal(err)
	}
	textMemro := e.remember(a, "Deploys for memro go out on Tuesdays.", "semantic")
	textBainup := e.remember(a, "BainUP keeps its data in SQLite.", "semantic")
	both := e.remember(a, "memro and bainup share one style guide.", "semantic")
	profile := e.remember(a, "Prefers short answers about memro.", "profile")
	lookalike := e.remember(a, "Memroize every decision.", "semantic")
	alias := e.remember(a, "The oldshop checkout flow is frozen.", "semantic")
	dotted := e.remember(a, "Reworked memro.backend retries.", "semantic")
	elsewhere := e.remember(a, "elsewhere ships on Fridays.", "semantic")
	issue := e.remember(a, "Fix sign-in redirect", "episodic")
	forged := e.remember(a, "memro and bainup both link here", "episodic")
	conn := uuid.New()
	if _, err := e.st.Pool.Exec(ctx, `INSERT INTO connector_connections (id, tenant_id, agent_id, provider, account_id, credentials) VALUES ($1, $2, $3, 'github', '42', '\x00')`, conn, tenant, a.id); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool.Exec(ctx, `UPDATE memories SET connection_id = $2, metadata = '{"repo":"memrohq/memro","url":"https://github.com/memrohq/memro/issues/5"}' WHERE id = $1`, issue, conn); err != nil {
		t.Fatal(err)
	}
	// Disconnected with "keep memories": connection_id is cleared, source_item stays.
	kept := e.remember(a, "Fix the checkout total", "episodic")
	if _, err := e.st.Pool.Exec(ctx, `UPDATE memories SET source_item = '123#7', metadata = '{"url":"https://github.com/acme/bainup/pull/7"}' WHERE id = $1`, kept); err != nil {
		t.Fatal(err)
	}
	// A GitHub link any caller could add is not the connector: the text rule applies (two projects, so global).
	if _, err := e.st.Pool.Exec(ctx, `UPDATE memories SET metadata = '{"url":"https://github.com/acme/bainup/issues/9"}' WHERE id = $1`, forged); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool.Exec(ctx, `INSERT INTO memory_relations (id, tenant_id, source_memory_id, target_memory_id, relation_type, created_by)
		VALUES ($1, $2, $3, $4, 'updates', $5)`, uuid.New(), tenant, textBainup, textMemro, a.id); err != nil {
		t.Fatal(err)
	}
	projectOf := func(mem string) string {
		var p *string
		if err := e.st.Pool.QueryRow(ctx, `SELECT project_id FROM memories WHERE id = $1`, mem).Scan(&p); err != nil {
			t.Fatal(err)
		}
		if p == nil {
			return ""
		}
		return *p
	}
	run := func(path string) map[string]any {
		code, body := e.do(nil, "", "POST", path, nil, bearer(admin))
		var r map[string]any
		if code != http.StatusOK || json.Unmarshal(body, &r) != nil {
			t.Fatalf("%s = %d %s", path, code, body)
		}
		return r
	}

	if code, _ := e.do(nil, "", "POST", "/admin/memory-projects/backfill", nil, bearer(session)); code != http.StatusForbidden {
		t.Fatalf("a non-admin ran the backfill: %d", code)
	}
	dry := run("/admin/memory-projects/backfill")
	if dry["dry_run"] != true || dry["from_source"].(float64) < 1 || dry["from_text"].(float64) < 2 || projectOf(textMemro) != "" {
		t.Fatalf("dry run = %v, wrote %q", dry, projectOf(textMemro))
	}
	applied := run("/admin/memory-projects/backfill?apply=true")
	if applied["dry_run"] != false || applied["edges_dropped"].(float64) < 1 {
		t.Fatalf("apply = %v", applied)
	}
	for mem, want := range map[string]string{textMemro: memro, textBainup: bainup, issue: memro, both: "", profile: "", lookalike: "",
		alias: legacy, dotted: "", elsewhere: "", forged: "", kept: bainup} {
		if got := projectOf(mem); got != want {
			t.Errorf("memory %s project = %q, want %q", mem, got, want)
		}
	}
	var edges, audits int
	if err := e.st.Pool.QueryRow(ctx, `SELECT count(*) FROM memory_relations WHERE source_memory_id = $1`, textBainup).Scan(&edges); err != nil {
		t.Fatal(err)
	}
	if edges != 0 {
		t.Fatal("an updates link between two projects survived")
	}
	if err := e.st.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE action = 'memory.project_backfill'`).Scan(&audits); err != nil || audits != 1 {
		t.Fatalf("audit rows = %d, %v (want 1: applied, not the dry run)", audits, err)
	}
	// A second run finds nothing new and doesn't count assignments it didn't make.
	again := run("/admin/memory-projects/backfill?apply=true")
	if again["from_source"].(float64) != 0 || again["from_text"].(float64) != 0 {
		t.Fatalf("second run = %v", again)
	}
}
