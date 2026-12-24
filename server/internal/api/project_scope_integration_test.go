// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

// Project-scoped memory (ADR 0044): a memory saved with a project is found only
// with that project, global memories (no project) are found everywhere, and two
// projects' memories are never compared or linked.

import (
	"context"
	"encoding/json"
	"net/url"
	"slices"
	"strings"
	"testing"
)

func (e *env) rememberIn(a agent, content string, fields map[string]any) (id string, project *string) {
	e.t.Helper()
	req := map[string]any{"content": content}
	for k, v := range fields {
		req[k] = v
	}
	code, b := e.do(&a, "v2", "POST", "/memory", j(req), nil)
	e.must(200, code, b, "create memory")
	var m struct {
		ID        string  `json:"id"`
		ProjectID *string `json:"project_id"`
	}
	_ = json.Unmarshal(b, &m)
	return m.ID, m.ProjectID
}

func (e *env) searchContents(a agent, query, extra string) []string {
	e.t.Helper()
	code, b := e.do(&a, "v2", "GET", "/search?query="+url.QueryEscape(query)+"&mode=keyword&limit=20"+extra, nil, nil)
	e.must(200, code, b, "search "+query)
	var r struct {
		Results []struct{ Content string } `json:"results"`
	}
	_ = json.Unmarshal(b, &r)
	out := make([]string, len(r.Results))
	for i, m := range r.Results {
		out[i] = m.Content
	}
	return out
}

func TestProjectMemoryIsFoundOnlyInItsProject(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	runtheory := "RunTheory stores its database in PostgreSQL."
	bainup := "BainUP stores its database in SQLite."
	global := "The user wants every database migration reviewed before deploy."
	e.rememberIn(a, runtheory, map[string]any{"memory_type": "semantic", "project_id": "github.com/fitra/runtheory"})
	e.rememberIn(a, bainup, map[string]any{"memory_type": "semantic", "project_id": "github.com/fitra/bainup"})
	e.rememberIn(a, global, map[string]any{"memory_type": "semantic"})

	in := e.searchContents(a, "database", "&project_id="+url.QueryEscape("github.com/fitra/bainup"))
	if !slices.Contains(in, bainup) || !slices.Contains(in, global) {
		t.Fatalf("BainUP search should find BainUP's and global memories, got %q", in)
	}
	if slices.Contains(in, runtheory) {
		t.Fatalf("BainUP search leaked RunTheory's memory: %q", in)
	}
	// No project: today's behavior, every memory.
	all := e.searchContents(a, "database", "")
	for _, want := range []string{runtheory, bainup, global} {
		if !slices.Contains(all, want) {
			t.Fatalf("search without a project should find %q, got %q", want, all)
		}
	}
	// A project nobody saved anything in still sees global memories.
	if got := e.searchContents(a, "database", "&project_id=other"); !slices.Equal(got, []string{global}) {
		t.Fatalf("another project should see only global memories, got %q", got)
	}
	// Temporal search is scoped the same way.
	code, b := e.do(&a, "v2", "GET", "/search/temporal?query=database&project_id="+url.QueryEscape("github.com/fitra/runtheory"), nil, nil)
	e.must(200, code, b, "temporal search")
	var tr struct {
		Results []struct{ Content string } `json:"results"`
	}
	_ = json.Unmarshal(b, &tr)
	for _, r := range tr.Results {
		if r.Content == bainup {
			t.Fatalf("RunTheory temporal search leaked BainUP's memory")
		}
	}
	// So is reasoning from memory (mee_reason).
	code, b = e.do(&a, "v2", "POST", "/mee/reason", j(map[string]any{"query": "why SQLite database", "project_id": "github.com/fitra/runtheory"}), nil)
	e.must(200, code, b, "reason")
	if strings.Contains(string(b), "SQLite.") {
		t.Fatalf("RunTheory reasoning used BainUP's memory: %s", b)
	}
	// So is the memory list (get_recent_memories), and it reports each memory's project.
	code, b = e.do(&a, "v2", "GET", "/memory/agent/"+a.id+"?project_id="+url.QueryEscape("github.com/fitra/bainup"), nil, nil)
	e.must(200, code, b, "list memories")
	var listed []struct {
		Content   string  `json:"content"`
		ProjectID *string `json:"project_id"`
	}
	_ = json.Unmarshal(b, &listed)
	if len(listed) != 2 {
		t.Fatalf("BainUP's list should hold its memory and the global one, got %+v", listed)
	}
	for _, m := range listed {
		if m.Content == runtheory {
			t.Fatal("BainUP's memory list leaked RunTheory's memory")
		}
		if m.Content == bainup && (m.ProjectID == nil || *m.ProjectID != "github.com/fitra/bainup") {
			t.Fatalf("listed BainUP memory reports project %v", m.ProjectID)
		}
	}
}

func TestSessionContextsStayInTheProject(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	session := "6a1f0c6e-5d1c-4b8e-9a51-0d8b3f3d6f10"
	e.rememberIn(a, "The cache layer uses Redis.", map[string]any{"memory_type": "semantic", "session_id": session, "project_id": "runtheory"})
	e.rememberIn(a, "Payments go through Stripe.", map[string]any{"memory_type": "semantic", "session_id": session, "project_id": "bainup"})
	code, b := e.do(&a, "v2", "GET", "/search?query=Payments+Stripe&mode=keyword&context_mode=session&project_id=bainup", nil, nil)
	e.must(200, code, b, "session search")
	if strings.Contains(string(b), "Redis") {
		t.Fatalf("BainUP's session context pulled in RunTheory's neighbouring memory: %s", b)
	}
}

func TestProfileAndExplicitGlobalMemoriesStayGlobal(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	if _, p := e.rememberIn(a, "The user prefers short commit messages.", map[string]any{"memory_type": "profile", "project_id": "p1"}); p != nil {
		t.Fatalf("a profile memory took project %q; preferences are global", *p)
	}
	if _, p := e.rememberIn(a, "Node 22 is the team's runtime.", map[string]any{"memory_type": "semantic", "project_id": "p1", "scope": "global"}); p != nil {
		t.Fatalf("scope global still took project %q", *p)
	}
	if _, p := e.rememberIn(a, "p1 deploys from main.", map[string]any{"memory_type": "semantic", "project_id": "p1"}); p == nil || *p != "p1" {
		t.Fatalf("a project memory lost its project: %v", p)
	}
	code, b := e.do(&a, "v2", "POST", "/memory", j(map[string]any{"content": "x", "project_id": string(make([]byte, 300))}), nil)
	e.must(400, code, b, "an oversized project id")
}

func TestProjectsNeverSupersedeEachOther(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	edges := func(newer, older string) (n int) {
		t.Helper()
		if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM memory_relations
			WHERE source_memory_id = $1 AND target_memory_id = $2`, newer, older).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	pair := func(olderProject, newerProject any) (string, string) {
		older, _ := e.rememberIn(a, "I lived in that apartment for 6 months", map[string]any{
			"memory_type": "episodic", "event_date": "2023-01-10T10:00:00Z", "project_id": olderProject})
		newer, _ := e.rememberIn(a, "I lived in that apartment for 2 years", map[string]any{
			"memory_type": "episodic", "event_date": "2023-08-20T14:00:00Z", "project_id": newerProject})
		return newer, older
	}
	if n := edges(pair("same", "same")); n == 0 {
		t.Fatal("control: two memories in one project should be linked")
	}
	if n := edges(pair("runtheory", "bainup")); n != 0 {
		t.Fatalf("a BainUP memory was linked to a RunTheory one (%d edges)", n)
	}
	if n := edges(pair(nil, "bainup")); n == 0 {
		t.Fatal("a project memory should still update a global one")
	}
}
