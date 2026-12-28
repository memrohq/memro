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
	gone, alive := create("codex:gone"), create("codex:alive")
	code, b := taskCall(e, key, "codex:alive", "POST", "/coordination/claim", map[string]any{"resource": "agents/codex:alive", "intent": "working", "ttl_seconds": 600})
	e.must(200, code, b, "a live status")
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE coordination_tasks SET updated_at = NOW() - INTERVAL '2 hours'`); err != nil {
		t.Fatal(err)
	}
	inbox := func() string {
		code, b := taskCall(e, key, lead, "GET", "/coordination/active?resource=inbox/"+lead, nil)
		e.must(200, code, b, "inbox")
		return string(b)
	}

	if n := api.ReportOrphanedTasks(e.api, t.Context(), 30*time.Minute); n != 1 {
		t.Fatalf("reported %d tasks, want only the one whose agent is gone", n)
	}
	got := inbox()
	if !strings.Contains(got, gone) || !strings.Contains(got, "codex:gone, which has had no live status") || strings.Contains(got, alive) {
		t.Fatalf("creator inbox = %s", got)
	}
	if n := api.ReportOrphanedTasks(e.api, t.Context(), 30*time.Minute); n != 0 {
		t.Fatalf("reported again: %d", n)
	}
}
