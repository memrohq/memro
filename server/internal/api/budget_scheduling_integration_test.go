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

func TestWorkerQuotaAndTaskReportsArriveSeparately(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	scope := "team:" + team.String()
	registerTaskWorker(e, owner.key, "machine-quota", "worker-quota", 1)
	report := func(fields map[string]any) (float64, bool, string) {
		t.Helper()
		fields["machine"], fields["worker_id"] = "machine-quota", "worker-quota"
		fields["session"], fields["tool"], fields["slots_free"] = "codex:quota", "codex", 1
		status, body := taskCall(e, owner.key, "codex:quota", "POST", "/coordination/workers/budget", fields)
		e.must(200, status, body, "submit partial report")
		var reply struct {
			Worker struct {
				Remaining float64 `json:"remaining_quota_percent"`
				Drain     bool    `json:"drain_only"`
				Outcome   string  `json:"last_task_outcome"`
				TaskID    string  `json:"last_task_id"`
			} `json:"worker"`
		}
		if err := json.Unmarshal(body, &reply); err != nil {
			t.Fatal(err)
		}
		if _, hasTask := fields["last_task_type"]; !hasTask && reply.Worker.TaskID != "" {
			t.Errorf("quota-only report attached earlier measurements to %q", reply.Worker.TaskID)
		}
		return reply.Worker.Remaining, reply.Worker.Drain, reply.Worker.Outcome
	}
	report(map[string]any{"remaining_quota_percent": 15})
	remaining, drain, outcome := report(map[string]any{"last_task_id": "tsk_done", "last_task_type": "bugfix", "last_task_duration_ms": 42000, "last_task_cost_usd": 0.18, "last_task_outcome": "success"})
	if !drain || remaining != 15 || outcome != "success" {
		t.Errorf("task completion cleared drain: remaining=%v drain=%v outcome=%q", remaining, drain, outcome)
	}
	var free int
	if err := e.st.Pool.QueryRow(t.Context(), "SELECT slots_free FROM coordination_workers WHERE scope_key=$1 AND worker_id='worker-quota'", scope).Scan(&free); err != nil || free != 0 {
		t.Errorf("drained worker slots = %d, want 0, err=%v", free, err)
	}
	remaining, drain, outcome = report(map[string]any{"remaining_quota_percent": 90, "last_task_id": "tsk_wrong"})
	if drain || remaining != 90 || outcome != "success" {
		t.Errorf("quota refresh lost task outcome: remaining=%v drain=%v outcome=%q", remaining, drain, outcome)
	}

	if err := e.st.Pool.QueryRow(t.Context(), "SELECT slots_free FROM coordination_workers WHERE scope_key=$1 AND worker_id='worker-quota'", scope).Scan(&free); err != nil || free != 1 {
		t.Errorf("recovered worker slots = %d, want 1, err=%v", free, err)
	}
	states, err := e.st.WorkerBudgetStates(t.Context(), scope)
	if err != nil || len(states) != 1 {
		t.Fatalf("worker states = %+v, err=%v", states, err)
	}
	got := states[0]
	if got.LastTaskCostUSD == nil || *got.LastTaskCostUSD != 0.18 || got.LastTaskDuration == nil || *got.LastTaskDuration != 42000 || got.LastTaskType != "bugfix" {
		t.Fatalf("quota heartbeat lost previous task measurements: %+v", got)
	}
	report(map[string]any{"last_task_id": "tsk_next", "last_task_type": "review", "last_task_outcome": "failed"})
	states, err = e.st.WorkerBudgetStates(t.Context(), scope)
	if err != nil || len(states) != 1 || states[0].LastTaskCostUSD != nil || states[0].LastTaskDuration != nil {
		t.Fatalf("new task inherited old measurements: %+v, err=%v", states, err)
	}
}
