// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"
)

func TestLowQuotaWorkerDrainsAndHandsQueueToCapablePeer(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	registerTaskWorker(e, owner.key, "host-a", "worker-a", 1)
	registerTaskWorker(e, owner.key, "host-b", "worker-b", 1)

	var tasks []taskView
	for _, title := range []string{"Migrate legacy alert status endpoint", "Document retry policy for audit exports"} {
		status, body := taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
			"repo": "memro", "title": title, "brief": "scheduled to the worker before its quota drains",
			"assignee": "codex:runner-a", "machine": "host-a",
		})
		e.must(201, status, body, "create worker task")
		var task taskView
		if err := json.Unmarshal(body, &task); err != nil {
			t.Fatal(err)
		}
		tasks = append(tasks, task)
	}

	status, body := taskCall(e, owner.key, "codex:runner-a", "POST", "/coordination/workers/budget", map[string]any{
		"worker_id": "worker-a", "machine": "host-a", "session": "codex:runner-a", "tool": "codex", "slots_free": 1,
		"remaining_quota_percent": 10, "last_task_id": "task-previous", "last_task_type": "bugfix", "last_task_cost_usd": 0.18,
		"last_task_duration_ms": 42000, "last_task_outcome": "success",
	})
	e.must(200, status, body, "report low quota")
	var drain struct {
		Reassigned int `json:"reassigned_tasks"`
		Worker     struct {
			DrainOnly bool `json:"drain_only"`
		} `json:"worker"`
	}
	if err := json.Unmarshal(body, &drain); err != nil {
		t.Fatal(err)
	}
	if !drain.Worker.DrainOnly || drain.Reassigned != len(tasks) {
		t.Fatalf("drain response = %s", body)
	}
	status, body = taskCall(e, owner.key, "codex:runner-a", "POST", "/coordination/workers/budget", map[string]any{
		"worker_id": "worker-a", "machine": "host-a", "session": "codex:runner-a", "tool": "codex", "slots_free": 1,
		"remaining_quota_percent": 10, "last_task_id": "task-previous", "last_task_type": "bugfix", "last_task_cost_usd": 0.18,
		"last_task_duration_ms": 42000, "last_task_outcome": "success",
	})
	e.must(200, status, body, "retry quota report")
	var historyCount int
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT COUNT(*) FROM coordination_worker_task_history WHERE worker_id='worker-a' AND task_id='task-previous'`).Scan(&historyCount); err != nil {
		t.Fatal(err)
	}
	if historyCount != 1 {
		t.Fatalf("retry created %d task history rows, want 1", historyCount)
	}

	status, body = taskCall(e, owner.key, "codex:runner-b", "POST", "/coordination/tasks/"+tasks[0].ID+"/claim", map[string]any{
		"machine": "host-b", "session": "codex:runner-b", "idempotency_key": "peer-claims-after-drain",
	})
	e.must(200, status, body, "peer claims handed-off task")
	var claimed taskView
	if err := json.Unmarshal(body, &claimed); err != nil {
		t.Fatal(err)
	}
	if claimed.State != "claimed" {
		t.Fatalf("peer claim state = %+v", claimed)
	}

	status, body = taskCall(e, owner.key, "codex:creator", "GET", "/coordination/workers/budget", nil)
	e.must(200, status, body, "read worker budget state")
	if !json.Valid(body) {
		t.Fatalf("invalid worker budget response: %s", body)
	}
}

func TestWorkerBudgetReportIsScopedAndValidatesQuota(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	registerTaskWorker(e, owner.key, "host-a", "worker-a", 1)
	status, body := taskCall(e, owner.key, "codex:runner-a", "POST", "/coordination/workers/budget", map[string]any{
		"worker_id": "worker-a", "machine": "other-machine", "session": "codex:runner-a", "tool": "codex", "slots_free": 1,
		"remaining_quota_percent": 10,
	})
	e.must(400, status, body, "reject mismatched machine")
	status, body = taskCall(e, owner.key, "codex:runner-a", "POST", "/coordination/workers/budget", map[string]any{
		"worker_id": "worker-a", "machine": "host-a", "session": "codex:runner-a", "tool": "codex", "slots_free": 1,
		"remaining_quota_percent": 101,
	})
	e.must(400, status, body, "reject invalid quota")
}
