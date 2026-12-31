// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/metrics"
)

// CoordinationEvent is one moment a hook logged: an agent refused, made to
// wait, warned about another worktree, or stopped from wiping a checkout.
type CoordinationEvent struct {
	ID        int64     `json:"id"`
	RepoID    string    `json:"repo_id,omitempty"`
	Session   string    `json:"session"`
	Tool      string    `json:"tool"`
	Outcome   string    `json:"outcome"`
	Resource  string    `json:"resource,omitempty"`
	Holder    string    `json:"holder,omitempty"`
	Detail    string    `json:"detail,omitempty"`
	TaskID    *string   `json:"task_id,omitempty"`
	AttemptID *string   `json:"attempt_id,omitempty"`
	At        time.Time `json:"t"`
}

// AddCoordinationEvents records events reported by an agent's hooks.
func (s *Store) AddCoordinationEvents(ctx context.Context, scopeKey, agentID string, events []CoordinationEvent) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, e := range events {
		if e.TaskID != nil {
			var valid bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_tasks WHERE id=$1 AND scope_key=$2)`, *e.TaskID, scopeKey).Scan(&valid); err != nil {
				return err
			}
			if !valid {
				return ErrTaskNotFound
			}
		}
		if e.AttemptID != nil {
			var valid bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_task_attempts a JOIN coordination_tasks t ON t.id=a.task_id WHERE a.id=$1 AND t.scope_key=$2 AND a.status='current' AND a.lease_expires_at>NOW() AND ($3::text IS NULL OR a.task_id=$3))`, *e.AttemptID, scopeKey, e.TaskID).Scan(&valid); err != nil {
				return err
			}
			if !valid {
				return ErrTaskFenced
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_events
			(scope_key, agent_id, session, tool, outcome, resource, holder, detail, task_id, attempt_id, repo_id)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
			scopeKey, agentID, sessionOrDefault(e.Session), e.Tool, e.Outcome, NormalizeResource(e.Resource), e.Holder, e.Detail, e.TaskID, e.AttemptID, NormalizeRepoID(e.RepoID)); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	for _, e := range events {
		metrics.CoordinationHookEvents.WithLabelValues(e.Outcome).Inc()
	}
	return nil
}

// ReceiveWarnings consumes only the first receipt per live inbox warning.
// A single statement fences concurrent retries and records the timeline entry
// atomically. Neither timestamps nor warning text come from the client.
func (s *Store) ReceiveWarnings(ctx context.Context, scope, agent, session string, ids []uuid.UUID) error {
	rows, err := s.Pool.Query(ctx, `WITH received AS (
		UPDATE coordination_intents SET warning_pending = FALSE
		WHERE scope_key = $1 AND resource = $2 AND id = ANY($3::uuid[])
			AND warning_pending AND expires_at > NOW()
		RETURNING id, GREATEST(0, EXTRACT(EPOCH FROM NOW() - created_at))::float8 AS seconds
	), logged AS (
		INSERT INTO coordination_events (scope_key, agent_id, session, outcome, detail)
		SELECT $1, $4, $5, 'warning-received', round(seconds*1000)::bigint::text || ' ms · ' || id::text FROM received
	)
	SELECT seconds FROM received`, scope, "inbox/"+session, ids, agent, session)
	if err != nil {
		return err
	}
	defer rows.Close()
	var delays []float64
	for rows.Next() {
		var seconds float64
		if err := rows.Scan(&seconds); err != nil {
			return err
		}
		delays = append(delays, seconds)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, seconds := range delays {
		metrics.CoordinationWarningDelivery.Observe(seconds)
	}
	return nil
}

// NotifyConflictPair atomically rate limits a cross-worktree notice, sends both
// editors an inbox message, and records the event. The key is per unordered
// session pair and file, so both sides racing to notify still produce one inbox
// message per hour across all machines.
func (s *Store) NotifyConflictPair(ctx context.Context, scopeKey, agentID, session, otherSession, resource, tool, message string) (bool, error) {
	resource = NormalizeResource(resource)
	pair := []string{session, otherSession}
	sort.Strings(pair)
	sum := sha256.Sum256([]byte(strings.Join(append(pair, resource), "\x00")))
	pairKey := hex.EncodeToString(sum[:])
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `INSERT INTO coordination_conflict_notices (scope_key, pair_key, notified_at)
		VALUES ($1, $2, NOW()) ON CONFLICT (scope_key, pair_key) DO UPDATE SET notified_at = NOW()
		WHERE coordination_conflict_notices.notified_at < NOW() - INTERVAL '1 hour'`, scopeKey, pairKey)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() == 0 {
		return false, nil
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_intents
		(id, scope_key, resource, agent_id, session, intent, created_at, expires_at, from_person, warning_pending)
		VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW() + INTERVAL '2 hours', FALSE, TRUE)`,
		uuid.New(), scopeKey, "inbox/"+otherSession, agentID, session, message); err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_intents
		(id, scope_key, resource, agent_id, session, intent, created_at, expires_at, from_person, warning_pending)
		VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW() + INTERVAL '2 hours', FALSE, TRUE)`,
		uuid.New(), scopeKey, "inbox/"+session, agentID, otherSession, message); err != nil {
		return false, err
	}
	peopleNotified, err := s.insertPersonConflictNotices(ctx, tx, scopeKey, pairKey, session, otherSession, session, agentID, resource, message)
	if err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_events
		(scope_key, agent_id, session, tool, outcome, resource, holder, detail)
		VALUES ($1, $2, $3, $4, 'conflict-pair-notified', $5, $6, '')`,
		scopeKey, agentID, sessionOrDefault(session), tool, resource, otherSession); err != nil {
		return false, err
	}
	if peopleNotified {
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_events
			(scope_key,agent_id,session,tool,outcome,resource,holder,detail)
			VALUES($1,$2,$3,$4,'person-conflict-notified',$5,$6,$7)`,
			scopeKey, agentID, sessionOrDefault(session), tool, resource, otherSession, message); err != nil {
			return false, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return true, nil
}

// NotifySymbolConflict sends both agents of a symbol conflict one inbox
// message, once per contract change (#290): the key is the conflict's
// signature and the two sessions, and unlike NotifyConflictPair it never
// repeats on a timer. A new change to the symbol is a new signature.
func (s *Store) NotifySymbolConflict(ctx context.Context, scopeKey, agentID string, c SymbolConflict, currentSessions ...string) (bool, error) {
	// A name-only match belongs on the board. Leave the notice key free
	// so a later resolved reference can still notify both sides.
	if c.Severity == "low" {
		return false, nil
	}
	pair := []string{c.ChangedBy, c.UsedBy}
	sort.Strings(pair)
	sum := sha256.Sum256([]byte(strings.Join(append(pair, c.Signature()), "\x00")))
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `INSERT INTO coordination_conflict_notices (scope_key, pair_key, notified_at)
		VALUES ($1, $2, NOW()) ON CONFLICT (scope_key, pair_key) DO NOTHING`, scopeKey, hex.EncodeToString(sum[:]))
	if err != nil || tag.RowsAffected() == 0 {
		return false, err
	}
	message := c.Notice()
	for _, to := range [][2]string{{c.ChangedBy, c.UsedBy}, {c.UsedBy, c.ChangedBy}} {
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_intents
			(id, scope_key, resource, agent_id, session, intent, created_at, expires_at, from_person, warning_pending)
			VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW() + INTERVAL '2 hours', FALSE, TRUE)`,
			uuid.New(), scopeKey, "inbox/"+to[0], agentID, to[1], message); err != nil {
			return false, err
		}
	}
	currentSession := ""
	if len(currentSessions) > 0 {
		currentSession = currentSessions[0]
	}
	peopleNotified, err := s.insertPersonConflictNotices(ctx, tx, scopeKey, hex.EncodeToString(sum[:]), c.ChangedBy, c.UsedBy, currentSession, agentID,
		c.Repo+"/"+c.DefinedIn+"#"+c.Symbol, message)
	if err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_events
		(scope_key, agent_id, session, tool, outcome, resource, holder, detail)
		VALUES ($1, $2, $3, 'server', 'symbol-conflict-notified', $4, $5, $6)`,
		scopeKey, agentID, c.ChangedBy, c.Repo+"/"+c.DefinedIn+"#"+c.Symbol, c.UsedBy, strings.Join(c.Changes, ", ")); err != nil {
		return false, err
	}
	if peopleNotified {
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_events
			(scope_key,agent_id,session,tool,outcome,resource,holder,detail)
			VALUES($1,$2,$3,'server','person-conflict-notified',$4,$5,$6)`,
			scopeKey, agentID, c.ChangedBy, c.Repo+"/"+c.DefinedIn+"#"+c.Symbol, c.UsedBy, message); err != nil {
			return false, err
		}
	}
	return true, tx.Commit(ctx)
}

// CoordinationEvents lists a scope's events since a time, newest first.
func (s *Store) CoordinationEvents(ctx context.Context, scopeKey string, since time.Time, limit int) ([]CoordinationEvent, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id, session, tool, outcome, resource, holder, detail, created_at, repo_id
		FROM coordination_events WHERE scope_key = $1 AND created_at >= $2
		ORDER BY created_at DESC, id DESC LIMIT $3`, scopeKey, since, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := []CoordinationEvent{}
	for rows.Next() {
		var e CoordinationEvent
		if err := rows.Scan(&e.ID, &e.Session, &e.Tool, &e.Outcome, &e.Resource, &e.Holder, &e.Detail, &e.At, &e.RepoID); err != nil {
			return nil, err
		}
		events = append(events, e)
	}
	return events, rows.Err()
}

// CoordinationChannel is the Postgres channel that says a scope's board changed.
const CoordinationChannel = "memro_coordination"

// NotifyCoordination tells every server instance that scopeKey's board changed.
func (s *Store) NotifyCoordination(ctx context.Context, scopeKey string) error {
	_, err := s.Pool.Exec(ctx, `SELECT pg_notify($1, $2)`, CoordinationChannel, scopeKey)
	return err
}

// ClaimPushWait reports whether an agent may buzz the phones now: true at most
// once per `every` per agent, across all server instances.
func (s *Store) ClaimPushWait(ctx context.Context, scopeKey, session string, every time.Duration) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `INSERT INTO push_waits (scope_key, session, pushed_at) VALUES ($1, $2, NOW())
		ON CONFLICT (scope_key, session) DO UPDATE SET pushed_at = NOW()
		WHERE push_waits.pushed_at < NOW() - $3::interval`, scopeKey, session, every)
	return tag.RowsAffected() == 1, err
}

// ClaimPushNotice deduplicates one lifecycle transition across server instances.
func (s *Store) ClaimPushNotice(ctx context.Context, scopeKey, session, state, transitionKey string) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `INSERT INTO push_agent_notices (scope_key, session, state, transition_key)
		VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, scopeKey, session, state, transitionKey)
	return tag.RowsAffected() == 1, err
}
