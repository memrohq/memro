// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// A refusal is evidence of a wait for a short time, not for the entire
// lifetime of the holder. A retry refreshes it. A release invalidates it.
const waitWindow = 2 * time.Minute

func (s *Store) recentWaits(ctx context.Context, scope string) ([]CoordinationEvent, error) {
	rows, err := s.Pool.Query(ctx, `SELECT session,resource,holder,outcome,detail,created_at
		FROM coordination_events WHERE scope_key=$1 AND created_at > NOW()-$2::interval
		AND outcome IN ('waiting','waited','deny','claim-blocked')
		ORDER BY session,resource,created_at DESC,id DESC`, scope, waitWindow)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []CoordinationEvent
	for rows.Next() {
		var e CoordinationEvent
		if err := rows.Scan(&e.Session, &e.Resource, &e.Holder, &e.Outcome, &e.Detail, &e.At); err != nil {
			return nil, err
		}
		events = append(events, e)
	}
	return pendingEvents(events), rows.Err()
}

// Task dispatch is optional. Check the catalog before referencing either
// table so coordination also works on installations without the dispatcher.
func (s *Store) hasTaskGraph(ctx context.Context) (bool, error) {
	var ok bool
	err := s.Pool.QueryRow(ctx, `SELECT to_regclass('coordination_tasks') IS NOT NULL
		AND to_regclass('coordination_task_attempts') IS NOT NULL`).Scan(&ok)
	return ok, err
}

func (s *Store) stuckTasks(ctx context.Context, scope string) ([]stuckTask, error) {
	if ok, err := s.hasTaskGraph(ctx); err != nil || !ok {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, `SELECT t.id,t.state,t.after_tasks,
		COALESCE(a.session, t.question->'asked_by'->>'session', CASE WHEN t.assignee NOT LIKE 'any:%' THEN t.assignee ELSE '' END),
		CASE WHEN t.state='waiting_for_input' THEN COALESCE((t.question->>'asked_at')::timestamptz,t.updated_at)
		     WHEN t.state='review_required' THEN t.updated_at ELSE t.created_at END
		FROM coordination_tasks t LEFT JOIN coordination_task_attempts a ON a.id=t.current_attempt_id AND a.task_id=t.id
		WHERE t.scope_key=$1 AND t.state NOT IN ('completed','cancelled','failed')`, scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tasks []stuckTask
	for rows.Next() {
		var t stuckTask
		if err := rows.Scan(&t.id, &t.state, &t.after, &t.session, &t.since); err != nil {
			return nil, err
		}
		tasks = append(tasks, t)
	}
	return tasks, rows.Err()
}

// ScanStuck reads one coordination scope. It never changes the underlying
// claims, task graph or permission state. Board reads and the background
// monitor can race safely, including across API replicas.
func (s *Store) ScanStuck(ctx context.Context, scope string, leases []Lease, presence []Presence, intents []Intent) ([]Stuck, bool, error) {
	events, err := s.recentWaits(ctx, scope)
	if err != nil {
		return nil, false, err
	}
	tasks, err := s.stuckTasks(ctx, scope)
	if err != nil {
		// A dispatcher upgrade must not interrupt ordinary coordination.
		slog.Warn("read task dependencies for stuck scan", "err", err)
	}
	items := detectStuck(time.Now(), leases, presence, intents, events, tasks)
	if len(items) == 0 {
		return items, false, nil
	}
	batch := &pgx.Batch{}
	// "user" is a mailbox name within this scope. Escalations only write
	// coordination intents and never resolve or provision an account.
	for _, item := range items {
		for _, target := range item.recipients() {
			batch.Queue(`INSERT INTO coordination_intents
				(id,scope_key,resource,agent_id,session,intent,created_at,expires_at)
				VALUES ($1,$2,$3,'memro-stuck','memro-stuck',$4,NOW(),NOW()+INTERVAL '2 hours')
				ON CONFLICT (id) DO NOTHING`, item.noticeID(scope, target), scope, "inbox/"+target, item.Message)
		}
	}
	if batch.Len() == 0 {
		return items, false, nil
	}
	result := s.Pool.SendBatch(ctx, batch)
	defer result.Close()
	changed := false
	for range batch.Len() {
		tag, err := result.Exec()
		if err != nil {
			return items, false, err
		}
		changed = changed || tag.RowsAffected() > 0
	}
	return items, changed, result.Close()
}

func (item Stuck) recipients() []string {
	// The earliest refusal slides as old events expire. Keep long waits
	// on the board so a retry cannot generate a new inbox note.
	if item.Kind == "long_wait" {
		return nil
	}
	if item.NeedsHuman {
		return append([]string{"user"}, item.Sessions...)
	}
	return item.Sessions
}

// The same live episode always gets the same inbox id. A new hold or
// question has a different start time. Poll time and prose are not keys.
func (item Stuck) noticeID(scope, target string) uuid.UUID {
	item.Message = ""
	item.Since = item.Since.UTC()
	key, _ := json.Marshal([]any{"memro-stuck", scope, target, item})
	return uuid.NewSHA1(uuid.NameSpaceOID, key)
}

// Only scopes with a recent wait, a pending human response or live task
// dependencies need a timed scan. No prompts are required to start the timer.
func (s *Store) StuckScopes(ctx context.Context) ([]string, error) {
	hasTasks, err := s.hasTaskGraph(ctx)
	if err != nil {
		return nil, err
	}
	query := `SELECT scope_key FROM coordination_events WHERE created_at>NOW()-$1::interval AND outcome IN ('waiting','deny','claim-blocked')
		UNION SELECT scope_key FROM coordination_leases WHERE released_at IS NULL AND expires_at>NOW()
			AND resource LIKE 'agents/%' AND status->>'state'='waiting_for_you'
		UNION SELECT scope_key FROM coordination_presence WHERE updated_at>NOW()-$2::interval
			AND resource LIKE 'agents/%' AND status->>'state'='waiting_for_you'`
	if hasTasks {
		query += ` UNION SELECT scope_key FROM coordination_tasks WHERE state IN ('waiting_for_input','review_required')
			OR (after_tasks <> '[]'::jsonb AND state NOT IN ('completed','cancelled','failed'))`
	}
	rows, err := s.Pool.Query(ctx, query, waitWindow, PresenceFresh)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// Record an actual refusal, not a preflight check or an advisory overlap.
func (s *Store) RecordBlockedClaim(ctx context.Context, scope, agent, session, resource, holder, mode string) error {
	if holder == "" || session == holder || strings.HasPrefix(resource, "agents/") || strings.HasPrefix(resource, "plans/") {
		return nil
	}
	return s.AddCoordinationEvents(ctx, scope, agent, []CoordinationEvent{{
		Session: session, Tool: "claim", Outcome: "claim-blocked", Resource: resource, Holder: holder, Detail: mode,
	}})
}
