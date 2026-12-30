// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"strings"
	"testing"
)

// #324: an interactive agent's task finishes when its PR merges (or is
// cancelled when the PR closes), and finished tasks never show as overlaps.
func TestTaskFinishByLinkedPR(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	const pr = "https://github.com/memrohq/memro/pull/324"
	merged := createOverlapTask(t, e, owner.key, "Finish tasks when PRs merge", []string{"server/internal/store/tasks.go"})
	closed := createOverlapTask(t, e, owner.key, "Rewrite the task board", []string{"cli/src/tasks.js"})
	call := func(method, path string, body map[string]any) (int, []byte) {
		return taskCall(e, owner.key, "claude-code:coordinator", method, path, body)
	}
	state := func(id string) (string, string) {
		status, body := call("GET", "/coordination/tasks/"+id, nil)
		e.must(200, status, body, "get task")
		var task struct {
			State  string `json:"state"`
			Result *struct {
				PRURL  *string `json:"pr_url"`
				Commit string  `json:"commit"`
			} `json:"result"`
		}
		_ = json.Unmarshal(body, &task)
		url := ""
		if task.Result != nil && task.Result.PRURL != nil {
			url = *task.Result.PRURL
		}
		return task.State, url
	}

	status, body := call("PUT", "/coordination/tasks/"+merged.ID, map[string]any{"pr_url": "https://example.com/pull/1"})
	e.must(400, status, body, "reject a non-GitHub PR link")
	status, body = call("PUT", "/coordination/tasks/"+merged.ID, map[string]any{"pr_url": pr, "paths": []string{"x"}})
	e.must(400, status, body, "pr_url is its own update")
	status, body = call("PUT", "/coordination/tasks/"+merged.ID, map[string]any{"pr_url": pr})
	e.must(200, status, body, "link PR")
	if st, url := state(merged.ID); st == "completed" || url != pr {
		t.Fatalf("after link: state=%s pr=%q", st, url)
	}

	status, body = call("POST", "/coordination/tasks/"+merged.ID+"/finish", map[string]any{"state": "done"})
	e.must(400, status, body, "unknown finish state")
	status, body = call("POST", "/coordination/tasks/"+merged.ID+"/finish", map[string]any{"state": "completed", "merge_commit": "not a sha"})
	e.must(400, status, body, "bad merge commit")
	status, body = call("POST", "/coordination/tasks/"+merged.ID+"/finish", map[string]any{"state": "completed", "pr_url": pr, "merge_commit": "b0ec44ed6"})
	e.must(200, status, body, "PR merged: complete the task")
	if st, _ := state(merged.ID); st != "completed" {
		t.Fatalf("merged task state = %s", st)
	}
	status, body = call("POST", "/coordination/tasks/"+merged.ID+"/finish", map[string]any{"state": "completed"})
	e.must(200, status, body, "finishing twice is a no-op")
	status, body = call("POST", "/coordination/tasks/"+merged.ID+"/finish", map[string]any{"state": "cancelled"})
	e.must(409, status, body, "a completed task cannot be cancelled")

	status, body = call("GET", "/coordination/tasks/"+merged.ID+"/events", nil)
	e.must(200, status, body, "events")
	if !strings.Contains(string(body), `"landed"`) || !strings.Contains(string(body), pr+" @ b0ec44ed6") || !strings.Contains(string(body), `"pr_linked"`) {
		t.Fatalf("missing landed/pr_linked events naming the PR and commit: %s", body)
	}

	status, body = call("POST", "/coordination/tasks/"+closed.ID+"/finish", map[string]any{"state": "cancelled", "note": "PR closed without merging"})
	e.must(200, status, body, "PR closed: cancel the task")
	if st, _ := state(closed.ID); st != "cancelled" {
		t.Fatalf("closed task state = %s", st)
	}

	// Neither finished task is offered as overlapping work any more.
	for _, q := range []struct{ title, path string }{
		{"Finish tasks when PRs merge", "server/internal/store/tasks.go"},
		{"Rewrite the task board", "cli/src/tasks.js"},
	} {
		status, overlaps := queryOverlaps(t, e, owner.key, q.title, []string{q.path})
		e.must(200, status, nil, "overlaps after finishing")
		for _, o := range overlaps {
			if o.Kind == "task" && (o.ID == merged.ID || o.ID == closed.ID) {
				t.Fatalf("finished task still overlaps: %+v", o)
			}
		}
	}
}
