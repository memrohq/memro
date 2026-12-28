// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/api"
)

// #515: a task named to an agent that has gone away is reported, once, to the
// agent that created it; a task whose agent is still live is left alone.
func TestOrphanedTasksTellTheCreator(t *testing.T) {
	e := setup(t)
	owner := e.person("")
	key := e.personalKey(owner)
	const lead = "claude-code:lead"
	create := func(assignee string) string {
		code, b := taskCall(e, key, lead, "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "Fix " + assignee, "brief": "b", "assignee": assignee, "allow_duplicate": true})
		e.must(201, code, b, "create")
		var task struct{ ID string }
		_ = json.Unmarshal(b, &task)
		return task.ID
	}
	gone, alive, synced, person := create("codex:gone"), create("codex:alive"), create("codex:synced"), create("person:00000000-0000-0000-0000-000000000001")
	code, b := taskCall(e, key, "codex:alive", "POST", "/coordination/claim", map[string]any{"resource": "agents/codex:alive", "intent": "working", "ttl_seconds": 600})
	e.must(200, code, b, "a live status")
	// Codex on #525: an agent seen only through its machine's synced presence is live too.
	if _, err := e.st.Pool.Exec(t.Context(), `INSERT INTO coordination_presence (scope_key, machine_id, session, resource, updated_at)
		SELECT scope_key, 'mac', 'codex:synced', 'agents/codex:synced', NOW() FROM coordination_tasks WHERE id = $1`, synced); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE coordination_tasks SET updated_at = NOW() - INTERVAL '2 hours' WHERE id = ANY($1)`, []string{gone, alive, synced, person}); err != nil {
		t.Fatal(err)
	}
	inbox := func() string {
		code, b := taskCall(e, key, lead, "GET", "/coordination/active?resource=inbox/"+lead, nil)
		e.must(200, code, b, "inbox")
		return string(b)
	}

	// Other tests share the database: check this test's tasks, not the total.
	reported := func(id string) int {
		var n int
		if err := e.st.Pool.QueryRow(t.Context(), `SELECT count(*) FROM coordination_task_events WHERE task_id = $1 AND event_type = 'assignee_gone'`, id).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	api.ReportOrphanedTasks(e.api, t.Context(), 30*time.Minute)
	if reported(gone) != 1 || reported(alive)+reported(synced)+reported(person) != 0 {
		t.Fatalf("reported gone=%d alive=%d synced=%d person=%d, want only the gone one", reported(gone), reported(alive), reported(synced), reported(person))
	}
	got := inbox()
	if !strings.Contains(got, gone) || !strings.Contains(got, "codex:gone, which has had no live status") || strings.Contains(got, alive) ||
		strings.Contains(got, synced) || strings.Contains(got, person) {
		t.Fatalf("creator inbox = %s", got)
	}
	api.ReportOrphanedTasks(e.api, t.Context(), 30*time.Minute)
	if reported(gone) != 1 {
		t.Fatalf("reported again: %d", reported(gone))
	}
}
