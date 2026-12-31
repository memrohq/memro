// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"
)

type overlapItem struct {
	Kind        string   `json:"kind"`
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	Machine     *string  `json:"machine"`
	Branch      *string  `json:"branch"`
	State       string   `json:"state"`
	Reason      string   `json:"reason"`
	SharedPaths []string `json:"shared_paths"`
}

type overlapTask struct {
	ID       string        `json:"id"`
	Paths    []string      `json:"paths"`
	Overlaps []overlapItem `json:"overlaps"`
}

func createOverlapTask(t *testing.T, e *env, key, title string, paths []string) overlapTask {
	t.Helper()
	status, body := taskCall(e, key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": title, "brief": "work brief", "paths": paths,
	})
	e.must(201, status, body, "create task for overlap test")
	var task overlapTask
	if err := json.Unmarshal(body, &task); err != nil {
		t.Fatal(err)
	}
	return task
}

func queryOverlaps(t *testing.T, e *env, key, title string, paths []string) (int, []overlapItem) {
	t.Helper()
	status, body := taskCall(e, key, "codex:checker", "POST", "/coordination/tasks/overlaps", map[string]any{
		"repo": "memro", "title": title, "brief": "not part of title matching", "paths": paths,
	})
	var response struct {
		Overlaps []overlapItem `json:"overlaps"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatalf("decode overlaps response: %v\n%s", err, body)
	}
	return status, response.Overlaps
}

func TestTaskDuplicateWorkDetectionAndPaths(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	base := createOverlapTask(t, e, owner.key, "Repair checkout keyboard", []string{"./memro/cli/src/"})
	if len(base.Paths) != 1 || base.Paths[0] != "cli/src" {
		t.Fatalf("stored paths = %v, want normalized [cli/src]", base.Paths)
	}

	status, overlaps := queryOverlaps(t, e, owner.key, "Refresh dashboard labels", []string{"cli/src2/button.js"})
	e.must(200, status, nil, "non-prefix path does not overlap")
	if len(overlaps) != 0 {
		t.Fatalf("cli/src2 unexpectedly overlapped: %+v", overlaps)
	}

	status, overlaps = queryOverlaps(t, e, owner.key, "Refresh dashboard labels", []string{"memro/cli/src/hook.js"})
	e.must(200, status, nil, "repo-prefixed task path overlaps")
	if len(overlaps) != 1 || overlaps[0].Kind != "task" || overlaps[0].ID != base.ID || overlaps[0].Reason != "paths" || len(overlaps[0].SharedPaths) != 1 || overlaps[0].SharedPaths[0] != "cli/src/hook.js" {
		t.Fatalf("path overlap = %+v", overlaps)
	}
	status, overlaps = queryOverlaps(t, e, owner.key, "Repair checkout keyboard", []string{"memro/cli/src/hook.js"})
	e.must(200, status, nil, "combined path and title overlap")
	if len(overlaps) != 1 || overlaps[0].Reason != "paths+title" {
		t.Fatalf("combined overlap reason = %+v", overlaps)
	}

	status, body := taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "Refresh dashboard labels", "brief": "same file", "paths": []string{"cli/src/hook.js"},
	})
	if status != 409 {
		t.Fatalf("duplicate create status = %d, body %s; want 409", status, body)
	}
	var conflict struct {
		Error    string        `json:"error"`
		Overlaps []overlapItem `json:"overlaps"`
	}
	if err := json.Unmarshal(body, &conflict); err != nil || conflict.Error != "possible duplicate work" || len(conflict.Overlaps) != 1 {
		t.Fatalf("duplicate response = %s, err=%v", body, err)
	}
	status, body = taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "Refresh dashboard labels", "brief": "explicit override", "paths": []string{"cli/src/hook.js"}, "allow_duplicate": true,
	})
	e.must(201, status, body, "allow duplicate task")
	var accepted overlapTask
	if err := json.Unmarshal(body, &accepted); err != nil {
		t.Fatal(err)
	}
	if len(accepted.Overlaps) != 1 || accepted.Overlaps[0].ID != base.ID {
		t.Fatalf("allow_duplicate omitted overlaps: %+v", accepted)
	}

	status, body = taskCall(e, owner.key, "codex:creator", "PUT", "/coordination/tasks/"+accepted.ID, map[string]any{
		"paths": []string{"memro/cli/src2/"},
	})
	e.must(200, status, body, "update paths only")
	status, body = taskCall(e, owner.key, "codex:creator", "GET", "/coordination/tasks/"+accepted.ID, nil)
	e.must(200, status, body, "get updated paths")
	var updated overlapTask
	if err := json.Unmarshal(body, &updated); err != nil || len(updated.Paths) != 1 || updated.Paths[0] != "cli/src2" {
		t.Fatalf("updated paths = %+v, err=%v", updated.Paths, err)
	}

	// The title threshold is inclusive at 0.5 over filtered word sets.
	threshold := createOverlapTask(t, e, owner.key, "Build dashboard search", nil)
	status, overlaps = queryOverlaps(t, e, owner.key, "Build dashboard filters", nil)
	e.must(200, status, nil, "title similarity at threshold")
	found := false
	for _, item := range overlaps {
		if item.ID == threshold.ID {
			found = item.Reason == "title"
		}
	}
	if !found {
		t.Fatalf("title similarity 0.5 was not reported: %+v", overlaps)
	}
	status, overlaps = queryOverlaps(t, e, owner.key, "Build account sync", nil)
	e.must(200, status, nil, "title similarity below threshold")
	for _, item := range overlaps {
		if item.ID == threshold.ID {
			t.Fatalf("title similarity below 0.5 was reported: %+v", item)
		}
	}

	// Current agent status, changed paths, and the legacy memro-files tag all
	// contribute live work to the overlaps endpoint.
	activeSession := "codex:active-overlap-test"
	status, body = taskCall(e, owner.key, activeSession, "POST", "/coordination/claim", map[string]any{
		"resource": "agents/" + activeSession, "session_id": activeSession,
		"intent": "working · memro — Build dashboard search [memro-files:memro%2Fserver%2Ftagged%2Ffile.go]", "ttl_seconds": 600,
		"status": map[string]any{"state": "working", "task": "Build dashboard search", "repo": "memro", "machine": "mac-machine", "branch": "agent-branch", "changed_files": []any{
			map[string]any{"path": "server/active/file.go"},
			map[string]any{"path": "server/history/file.go", "committed": true},
		}},
	})
	e.must(200, status, body, "record active agent")
	status, overlaps = queryOverlaps(t, e, owner.key, "Unrelated settings page", []string{"server/history/file.go"})
	e.must(200, status, nil, "committed history")
	for _, item := range overlaps {
		if item.ID == activeSession {
			t.Fatalf("committed history counted as active work: %+v", item)
		}
	}
	status, overlaps = queryOverlaps(t, e, owner.key, "Unrelated dashboard form", []string{"memro/server/active/file.go"})
	e.must(200, status, nil, "active changed paths overlap")
	var active *overlapItem
	for i := range overlaps {
		if overlaps[i].Kind == "agent" && overlaps[i].ID == activeSession {
			active = &overlaps[i]
		}
	}
	if active == nil || active.Reason != "paths" || active.State != "working" || active.Machine == nil || *active.Machine != "mac-machine" || active.Branch == nil || *active.Branch != "agent-branch" {
		t.Fatalf("active agent overlap = %+v", overlaps)
	}
	status, overlaps = queryOverlaps(t, e, owner.key, "Build dashboard filters", nil)
	e.must(200, status, nil, "agent title similarity at threshold")
	activeTitle := false
	for _, item := range overlaps {
		if item.Kind == "agent" && item.ID == activeSession && item.Reason == "title" {
			activeTitle = true
		}
	}
	if !activeTitle {
		t.Fatalf("agent title similarity 0.5 was not reported: %+v", overlaps)
	}
	status, overlaps = queryOverlaps(t, e, owner.key, "Build account sync", nil)
	e.must(200, status, nil, "agent title similarity below threshold")
	for _, item := range overlaps {
		if item.Kind == "agent" && item.ID == activeSession {
			t.Fatalf("agent title similarity below 0.5 was reported: %+v", item)
		}
	}
	status, overlaps = queryOverlaps(t, e, owner.key, "Unrelated settings page", []string{"server/tagged/file.go"})
	e.must(200, status, nil, "memro-files intent overlaps")
	if len(overlaps) != 1 || overlaps[0].ID != activeSession || overlaps[0].Reason != "paths" {
		t.Fatalf("memro-files overlap = %+v", overlaps)
	}

	planSession := "codex:planned-overlap-test"
	status, body = taskCall(e, owner.key, planSession, "POST", "/coordination/intent", map[string]any{
		"resource": "plans/repo-id/plan-id", "session_id": planSession,
		"intent": `memro-plan:{"paths":["memro/server/planned/file.go"],"branch":"plan-branch","checkout":"/tmp/memro"}`, "ttl_seconds": 600,
	})
	e.must(200, status, body, "record planned work intent")
	status, overlaps = queryOverlaps(t, e, owner.key, "Unrelated settings page", []string{"server/planned/file.go"})
	e.must(200, status, nil, "planned paths overlap")
	if len(overlaps) != 1 || overlaps[0].ID != planSession || overlaps[0].Branch == nil || *overlaps[0].Branch != "plan-branch" {
		t.Fatalf("plan overlap = %+v", overlaps)
	}
	status, body = taskCall(e, owner.key, planSession, "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "Implement planned file", "brief": "same session owns this plan", "paths": []string{"server/planned/file.go"},
	})
	e.must(201, status, body, "same session can create its planned task")
	status, body = taskCall(e, owner.key, "codex:other-planner", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "Implement planned file elsewhere", "brief": "different session", "paths": []string{"server/planned/file.go"},
	})
	if status != 409 {
		t.Fatalf("different session create status = %d, body %s; want 409", status, body)
	}
	var planConflict struct {
		Overlaps []overlapItem `json:"overlaps"`
	}
	if err := json.Unmarshal(body, &planConflict); err != nil {
		t.Fatalf("decode plan conflict: %v\n%s", err, body)
	}
	foundPlan := false
	for _, item := range planConflict.Overlaps {
		if item.Kind == "agent" && item.ID == planSession {
			foundPlan = true
		}
	}
	if !foundPlan {
		t.Fatalf("different session did not see planned agent overlap: %+v", planConflict.Overlaps)
	}

	fileSession := "codex:file-hold-overlap-test"
	status, body = taskCall(e, owner.key, fileSession, "POST", "/coordination/claim", map[string]any{
		"resource": "memro/server/held/file.go", "session_id": fileSession, "intent": "editing held path", "ttl_seconds": 600,
	})
	e.must(200, status, body, "record file hold")
	status, overlaps = queryOverlaps(t, e, owner.key, "Unrelated settings page", []string{"server/held/file.go"})
	e.must(200, status, nil, "file hold overlaps")
	if len(overlaps) != 1 || overlaps[0].ID != fileSession || overlaps[0].Kind != "agent" {
		t.Fatalf("file hold overlap = %+v", overlaps)
	}

	// Terminal tasks are never candidates.
	for _, state := range []string{"completed", "cancelled", "failed"} {
		terminal := createOverlapTask(t, e, owner.key, "Unique terminal work "+state, []string{"server/terminal/" + state})
		if _, err := e.st.Pool.Exec(t.Context(), `UPDATE coordination_tasks SET state=$2 WHERE id=$1`, terminal.ID, state); err != nil {
			t.Fatal(err)
		}
		status, overlaps = queryOverlaps(t, e, owner.key, "Completely different task", []string{"server/terminal/" + state + "/file.go"})
		e.must(200, status, nil, "ignore terminal task")
		for _, item := range overlaps {
			if item.ID == terminal.ID {
				t.Fatalf("terminal task %s was reported: %+v", state, item)
			}
		}
	}

	// A terminal agent status means its session no longer contributes paths.
	endedSession := "codex:ended-overlap-test"
	status, body = taskCall(e, owner.key, endedSession, "POST", "/coordination/claim", map[string]any{
		"resource": "agents/" + endedSession, "session_id": endedSession,
		"intent": "finished · memro — Ended path task", "ttl_seconds": 600,
		"status": map[string]any{"state": "finished", "task": "Ended path task", "repo": "memro", "machine": "old-machine", "branch": "old-branch", "changed_files": []any{map[string]any{"path": "server/ended/file.go"}}},
	})
	e.must(200, status, body, "record ended agent")
	status, overlaps = queryOverlaps(t, e, owner.key, "Unrelated work", []string{"server/ended/file.go"})
	e.must(200, status, nil, "ignore ended agent")
	for _, item := range overlaps {
		if item.Kind == "agent" && item.ID == endedSession {
			t.Fatalf("ended agent was reported: %+v", item)
		}
	}

	// A later working lease supersedes the terminal status in the session's
	// history, so resumed work remains visible to duplicate detection.
	resumedSession := "codex:resumed-after-crash-overlap-test"
	status, body = taskCall(e, owner.key, resumedSession, "POST", "/coordination/claim", map[string]any{
		"resource": "agents/" + resumedSession, "session_id": resumedSession,
		"intent": "crashed · memro — Previously crashed work", "ttl_seconds": 600,
		"status": map[string]any{"state": "crashed", "task": "Previously crashed work", "repo": "memro", "machine": "win-machine", "branch": "old-branch", "changed_files": []any{map[string]any{"path": "server/resumed/file.go"}}},
	})
	e.must(200, status, body, "record prior crashed agent lease")
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE coordination_leases SET released_at=NOW(), release_status='completed' WHERE holder_session=$1 AND resource=$2 AND released_at IS NULL`, resumedSession, "agents/"+resumedSession); err != nil {
		t.Fatal(err)
	}
	status, body = taskCall(e, owner.key, resumedSession, "POST", "/coordination/claim", map[string]any{
		"resource": "agents/" + resumedSession, "session_id": resumedSession,
		"intent": "working · memro — Resumed work", "ttl_seconds": 600,
		"status": map[string]any{"state": "working", "task": "Resumed work", "repo": "memro", "machine": "win-machine", "branch": "new-branch", "changed_files": []any{map[string]any{"path": "server/resumed/file.go"}}},
	})
	e.must(200, status, body, "record current working lease after crash")
	status, overlaps = queryOverlaps(t, e, owner.key, "Unrelated resumed work", []string{"server/resumed/file.go"})
	e.must(200, status, nil, "current lease overrides terminal history")
	resumed := false
	for _, item := range overlaps {
		if item.Kind == "agent" && item.ID == resumedSession && item.State == "working" {
			resumed = true
		}
	}
	if !resumed {
		t.Fatalf("resumed agent was hidden by terminal history: %+v", overlaps)
	}

	// Separate account/team scopes do not expose tasks or agent sessions.
	_, other := e.newTeam()
	private := createOverlapTask(t, e, other.key, "Private account collision", []string{"server/private/file.go"})
	otherSession := "codex:other-account"
	status, body = taskCall(e, other.key, otherSession, "POST", "/coordination/claim", map[string]any{
		"resource": "agents/" + otherSession, "session_id": otherSession,
		"intent": "working · memro — Private account task", "ttl_seconds": 600,
		"status": map[string]any{"state": "working", "task": "Private account task", "repo": "memro", "machine": "other-machine", "branch": "private-branch", "changed_files": []any{map[string]any{"path": "server/private/file.go"}}},
	})
	e.must(200, status, body, "record agent in other account")
	status, overlaps = queryOverlaps(t, e, owner.key, "Private account collision", []string{"server/private/file.go"})
	e.must(200, status, nil, "isolate account overlaps")
	for _, item := range overlaps {
		if item.ID == private.ID || item.ID == otherSession {
			t.Fatalf("other account work leaked: %+v", item)
		}
	}
}

func TestTaskDependentIsNotDuplicateOfItsParent(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	parent := createOverlapTask(t, e, owner.key, "E2E task A", []string{"cli/src/hook.js"})
	status, body := taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "E2E task B", "brief": "runs after A", "paths": []string{"cli/src/hook.js"}, "after": []string{parent.ID},
	})
	e.must(201, status, body, "a dependent task is created without a duplicate warning")
	status, body = taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "E2E task C", "brief": "independent", "paths": []string{"cli/src/hook.js"},
	})
	if status != 409 {
		t.Fatalf("an unrelated task on the same file = %d, body %s; want 409", status, body)
	}
}
