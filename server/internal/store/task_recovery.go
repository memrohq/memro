// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// RecoveryPreview contains lifecycle signals only. An advisory session report
// cannot authorize a retry or establish that a process actually stopped.
type RecoveryPreview struct {
	TaskID         string     `json:"task_id"`
	State          string     `json:"state"`
	AttemptID      string     `json:"attempt_id,omitempty"`
	Assessment     string     `json:"assessment"`
	HeartbeatAt    *time.Time `json:"heartbeat_at,omitempty"`
	LeaseExpiresAt *time.Time `json:"lease_expires_at,omitempty"`
	SessionEnded   bool       `json:"session_ended"`
	LiveActivity   bool       `json:"live_activity"`
	RecentWrite    bool       `json:"recent_write_signal"`
	RecentTurn     bool       `json:"recent_turn"`
	AttemptsLeft   int        `json:"attempts_left"`
	SuggestRetry   bool       `json:"suggest_retry"`
}

// PreviewTaskRecovery checks the same attempt after GetTask has applied normal
// lease expiry. Project presence may live outside the task's team scope.
func (s *Store) PreviewTaskRecovery(ctx context.Context, t *Task, scope string) (RecoveryPreview, error) {
	p := RecoveryPreview{TaskID: t.ID, State: t.State, Assessment: "not_expired"}
	a := t.Attempt
	if a == nil {
		return p, nil
	}
	p.AttemptID, p.HeartbeatAt, p.LeaseExpiresAt = a.AttemptID, &a.HeartbeatAt, &a.LeaseExpiresAt
	var count int
	var expired bool
	var from, endedAt string
	// History can be replayed on each sync. released_at is ingestion time,
	// so require a terminal event timestamp from the worker itself.
	err := s.Pool.QueryRow(ctx, `SELECT
 (SELECT count(*) FROM coordination_task_attempts WHERE task_id=t.id),
 a.status='expired',
 COALESCE((SELECT from_state FROM coordination_task_events
 WHERE task_id=t.id AND attempt_id=a.id AND event_type='heartbeat_gap'
 ORDER BY occurred_at DESC LIMIT 1),''),
 COALESCE(ended.event_ms,''),
 EXISTS(SELECT 1 FROM coordination_presence WHERE scope_key=$4 AND updated_at>NOW()-$5::interval
   AND (session IN (a.session,ended.holder_session) OR (status->>'task_id'=t.id AND status->>'attempt_id'=a.id)))
 OR EXISTS(SELECT 1 FROM coordination_leases WHERE scope_key=$4 AND released_at IS NULL AND expires_at>NOW()
   AND (holder_session IN (a.session,ended.holder_session) OR (status->>'task_id'=t.id AND status->>'attempt_id'=a.id))),
 EXISTS(SELECT 1 FROM working_memory w CROSS JOIN LATERAL jsonb_array_elements(w.lines) l
   WHERE w.scope_key=t.scope_key AND w.key=t.id AND w.expires_at>NOW()
   AND (l->>'at')::timestamptz>=GREATEST(a.created_at,NOW()-interval '10 minutes')),
 EXISTS(SELECT 1 FROM coordination_events WHERE scope_key IN (t.scope_key,$4)
   AND outcome IN ('shared-edit','unclaimed-write')
   -- Hooks omit task IDs. Accept untagged warnings only for this attempt's
   -- session or its matched terminal child, never a different tagged run.
   AND ((task_id=t.id AND attempt_id=a.id)
     OR (task_id IS NULL AND attempt_id IS NULL AND session IN (a.session,ended.holder_session)
       AND created_at>=a.created_at))
   AND created_at>NOW()-interval '10 minutes')
 FROM coordination_tasks t JOIN coordination_task_attempts a ON a.id=t.current_attempt_id AND a.task_id=t.id
 LEFT JOIN LATERAL (
   SELECT holder_session,status->>'event_at_ms' AS event_ms FROM coordination_leases
   WHERE scope_key=$4 AND resource='agents/'||holder_session
   AND released_at>=a.heartbeat_at AND status->>'machine'=a.machine AND a.machine<>''
   AND status->>'state' IN ('crashed','stopped','finished')
   AND ((status->>'task_id'=t.id AND status->>'attempt_id'=a.id)
     OR (holder_session=a.session AND NOT (status ? 'task_id' OR status ? 'attempt_id')))
   ORDER BY released_at DESC LIMIT 1
 ) ended ON true
 WHERE t.id=$1 AND t.scope_key=$2 AND a.id=$3 AND t.state=$6 AND a.heartbeat_at=$7`,
		t.ID, t.ScopeKey, a.AttemptID, scope, PresenceFresh, t.State, a.HeartbeatAt).Scan(&count, &expired, &from, &endedAt, &p.LiveActivity, &p.RecentTurn, &p.RecentWrite)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, ErrTaskStaleAttempt
	}
	if err != nil {
		return p, err
	}
	p.AttemptsLeft = max(0, t.RetryPolicy.MaxAttempts-count)
	if ms, err := strconv.ParseInt(endedAt, 10, 64); err == nil {
		p.SessionEnded = ms >= a.HeartbeatAt.UnixMilli() && ms <= time.Now().UnixMilli()
	}
	switch {
	case t.State != "needs_attention":
	case !expired || (from != "claimed" && from != "running") || t.pendingQuestion() || p.AttemptsLeft == 0:
		p.Assessment = "review_manually"
	case p.LiveActivity || p.RecentTurn || p.RecentWrite || !p.SessionEnded:
		p.Assessment = "check_worker"
	default:
		p.Assessment = "likely_abandoned"
		p.SuggestRetry = true
	}
	return p, nil
}
