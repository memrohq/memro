// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"
)

// The machine sync says when a ready task for one of its agents changed, so the
// machine starts it at once instead of at its next timed check (#544).
func TestSyncReportsReadyTasksForThisMachine(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	const here, elsewhere = "codex:aaaa1111", "codex:bbbb2222"
	readyAt := func(machine, session string) any {
		t.Helper()
		status, body := taskCall(e, owner.key, "local:"+machine, "POST", "/coordination/sync", map[string]any{
			"machine_id": "id-" + machine,
			"host":       machine,
			"leases":     []map[string]any{{"resource": "agents/" + session, "session": session, "intent": "idle"}},
		})
		e.must(200, status, body, "sync")
		var answer map[string]any
		if err := json.Unmarshal(body, &answer); err != nil {
			t.Fatal(err)
		}
		return answer["tasks_ready_at"]
	}
	if at := readyAt("m-here", here); at != nil {
		t.Fatalf("no task yet, got %v", at)
	}
	status, body := taskCall(e, owner.key, "claude-code:lead0000", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "Rank recall", "brief": "b", "assignee": here})
	e.must(201, status, body, "create task")
	first := readyAt("m-here", here)
	if first == nil {
		t.Fatal("the assignee's machine is not told about its ready task")
	}
	if at := readyAt("m-other", elsewhere); at != nil {
		t.Fatalf("another machine's agent was told: %v", at)
	}
	status, body = taskCall(e, owner.key, "claude-code:lead0000", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "Any codex", "brief": "b", "assignee": "any:codex", "machine": "m-other"})
	e.must(201, status, body, "create pool task")
	if at := readyAt("m-other", elsewhere); at == nil {
		t.Fatal("a pool task for this machine is not reported")
	}
	if at := readyAt("m-here", here); at != first {
		t.Fatalf("another machine's pool task changed this machine's answer: %v -> %v", first, at)
	}
	// A task pinned to another machine is not this machine's, even for its session.
	status, body = taskCall(e, owner.key, "claude-code:lead0000", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "Pinned", "brief": "b", "assignee": here, "machine": "m-other"})
	e.must(201, status, body, "create pinned task")
	if at := readyAt("m-here", here); at != first {
		t.Fatalf("a task pinned to another machine woke this one: %v -> %v", first, at)
	}
}
