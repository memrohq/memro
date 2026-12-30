// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

const workerDrainThresholdPercent = 15

var ErrWorkerNotFound = errors.New("coordination worker not found")

// WorkerBudgetReport is the worker's last quota and task cost heartbeat.
type WorkerBudgetReport struct {
	WorkerID         string   `json:"worker_id"`
	Machine          string   `json:"machine"`
	Session          string   `json:"session"`
	Tool             string   `json:"tool"`
	SlotsFree        int      `json:"slots_free"`
	RemainingPercent *float64 `json:"remaining_quota_percent"`
	LastTaskID       string   `json:"last_task_id,omitempty"`
	LastTaskType     string   `json:"last_task_type,omitempty"`
	LastTaskCostUSD  *float64 `json:"last_task_cost_usd,omitempty"`
	LastTaskDuration *int64   `json:"last_task_duration_ms,omitempty"`
	LastTaskOutcome  string   `json:"last_task_outcome,omitempty"`
}

// WorkerBudgetState is the persisted worker scheduling signal.
type WorkerBudgetState struct {
	WorkerBudgetReport
	DrainOnly  bool      `json:"drain_only"`
	ReportedAt time.Time `json:"reported_at"`
}

// ReportWorkerBudget records the quota heartbeat and, below the drain
// threshold, returns the worker's queued tasks to the tool-wide queue.
func (s *Store) ReportWorkerBudget(ctx context.Context, scope string, report WorkerBudgetReport) (WorkerBudgetState, int, error) {
	if report.WorkerID == "" || report.Machine == "" || report.Session == "" || report.SlotsFree < 0 || (report.Tool != "codex" && report.Tool != "claude") {
		return WorkerBudgetState{}, 0, errors.New("worker_id, machine, session, supported tool, and non-negative slots_free are required")
	}
	if report.RemainingPercent != nil && (*report.RemainingPercent < 0 || *report.RemainingPercent > 100) {
		return WorkerBudgetState{}, 0, errors.New("remaining_quota_percent must be between 0 and 100")
	}
	if report.LastTaskCostUSD != nil && *report.LastTaskCostUSD < 0 || report.LastTaskDuration != nil && *report.LastTaskDuration < 0 {
		return WorkerBudgetState{}, 0, errors.New("task cost and duration must be non-negative")
	}
	if report.LastTaskType != "" && report.LastTaskID == "" {
		return WorkerBudgetState{}, 0, errors.New("last_task_id is required with task history")
	}
	drain := report.RemainingPercent != nil && *report.RemainingPercent <= workerDrainThresholdPercent
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return WorkerBudgetState{}, 0, err
	}
	defer tx.Rollback(ctx)
	var machine string
	if err := tx.QueryRow(ctx, `SELECT machine FROM coordination_workers WHERE scope_key=$1 AND worker_id=$2 FOR UPDATE`, scope, report.WorkerID).Scan(&machine); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return WorkerBudgetState{}, 0, ErrWorkerNotFound
		}
		return WorkerBudgetState{}, 0, err
	}
	if machine != report.Machine {
		return WorkerBudgetState{}, 0, fmt.Errorf("worker machine does not match registration")
	}
	// Quota hooks and task completion reports arrive independently. The
	// worker row is already locked. Merge the two signals in the upsert so
	// missing quota cannot put a drained worker back into rotation.
	state := WorkerBudgetState{WorkerBudgetReport: report}
	if report.LastTaskType == "" {
		// The snapshot has no stored ID. Never label retained measurements
		// with an unrelated ID from a quota-only heartbeat.
		state.LastTaskID = ""
	}
	if err := tx.QueryRow(ctx, `INSERT INTO coordination_worker_budget AS b
		(scope_key,worker_id,machine,session,tool,slots_free,remaining_quota_percent,drain_only,last_task_type,last_task_cost_usd,last_task_duration_ms,last_task_outcome,reported_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
		ON CONFLICT(scope_key,worker_id) DO UPDATE SET machine=EXCLUDED.machine,session=EXCLUDED.session,tool=EXCLUDED.tool,
		slots_free=EXCLUDED.slots_free,
		remaining_quota_percent=COALESCE(EXCLUDED.remaining_quota_percent,b.remaining_quota_percent),
		drain_only=CASE WHEN EXCLUDED.remaining_quota_percent IS NULL THEN b.drain_only ELSE EXCLUDED.drain_only END,
		last_task_type=CASE WHEN EXCLUDED.last_task_type='' THEN b.last_task_type ELSE EXCLUDED.last_task_type END,
		last_task_cost_usd=CASE WHEN EXCLUDED.last_task_type='' THEN b.last_task_cost_usd ELSE EXCLUDED.last_task_cost_usd END,
		last_task_duration_ms=CASE WHEN EXCLUDED.last_task_type='' THEN b.last_task_duration_ms ELSE EXCLUDED.last_task_duration_ms END,
		last_task_outcome=CASE WHEN EXCLUDED.last_task_type='' THEN b.last_task_outcome ELSE EXCLUDED.last_task_outcome END,
		reported_at=NOW()
		RETURNING remaining_quota_percent,drain_only,last_task_type,last_task_cost_usd,last_task_duration_ms,last_task_outcome,reported_at`,
		scope, report.WorkerID, report.Machine, report.Session, report.Tool, report.SlotsFree, report.RemainingPercent, drain, report.LastTaskType,
		report.LastTaskCostUSD, report.LastTaskDuration, report.LastTaskOutcome).Scan(
		&state.RemainingPercent, &state.DrainOnly, &state.LastTaskType, &state.LastTaskCostUSD, &state.LastTaskDuration, &state.LastTaskOutcome, &state.ReportedAt); err != nil {
		return WorkerBudgetState{}, 0, err
	}
	if report.LastTaskType != "" {
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_worker_task_history(scope_key,worker_id,task_id,tool,task_type,cost_usd,duration_ms,outcome)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(scope_key,worker_id,task_id) DO NOTHING`, scope, report.WorkerID, report.LastTaskID, report.Tool, report.LastTaskType, report.LastTaskCostUSD, report.LastTaskDuration, report.LastTaskOutcome); err != nil {
			return WorkerBudgetState{}, 0, err
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE coordination_workers SET slots_free=$3 WHERE scope_key=$1 AND worker_id=$2`, scope, report.WorkerID, report.SlotsFree); err != nil {
		return WorkerBudgetState{}, 0, err
	}

	reassigned := 0
	// Only a fresh low-quota report identifies a session to drain.
	if drain {
		rows, err := tx.Query(ctx, `SELECT id,state FROM coordination_tasks WHERE scope_key=$1 AND assignee=$2 AND state IN ('queued','ready') ORDER BY created_at FOR UPDATE`, scope, report.Session)
		if err != nil {
			return WorkerBudgetState{}, 0, err
		}
		type queuedTask struct{ id, state string }
		var tasks []queuedTask
		for rows.Next() {
			var task queuedTask
			if err := rows.Scan(&task.id, &task.state); err != nil {
				rows.Close()
				return WorkerBudgetState{}, 0, err
			}
			tasks = append(tasks, task)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return WorkerBudgetState{}, 0, err
		}
		rows.Close()
		assignee := "any:" + report.Tool
		for _, task := range tasks {
			if _, err := tx.Exec(ctx, `UPDATE coordination_tasks SET assignee=$2,machine=NULL,updated_at=NOW() WHERE id=$1`, task.id, assignee); err != nil {
				return WorkerBudgetState{}, 0, err
			}
			if err := s.appendTaskEvent(ctx, tx, task.id, scope, "worker_drained", nil, TaskActor{Kind: "system"}, &task.state, &task.state, "worker budget low; returned to "+assignee); err != nil {
				return WorkerBudgetState{}, 0, err
			}
			reassigned++
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return WorkerBudgetState{}, 0, err
	}
	return state, reassigned, nil
}

func (s *Store) WorkerBudgetStates(ctx context.Context, scope string) ([]WorkerBudgetState, error) {
	rows, err := s.Pool.Query(ctx, `SELECT worker_id,machine,session,tool,slots_free,remaining_quota_percent,last_task_type,last_task_cost_usd,last_task_duration_ms,last_task_outcome,drain_only,reported_at
		FROM coordination_worker_budget WHERE scope_key=$1 ORDER BY worker_id`, scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]WorkerBudgetState, 0)
	for rows.Next() {
		var state WorkerBudgetState
		if err := rows.Scan(&state.WorkerID, &state.Machine, &state.Session, &state.Tool, &state.SlotsFree, &state.RemainingPercent, &state.LastTaskType, &state.LastTaskCostUSD, &state.LastTaskDuration, &state.LastTaskOutcome, &state.DrainOnly, &state.ReportedAt); err != nil {
			return nil, err
		}
		out = append(out, state)
	}
	return out, rows.Err()
}
