// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package store

import (
	"context"
	"time"
)

type CoordinationPushEvent struct {
	ID           int64
	CreatedAt    time.Time
	PresenceOnly bool
}

// PublishCoordinationPush stores a durable invalidation cursor before waking
// every SSE listener. Clients refetch authorized board resources after it.
func (s *Store) PublishCoordinationPush(ctx context.Context, scope string, presenceOnly bool) (int64, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	// Sequence IDs are allocated before commit. Serialize short publish
	// transactions so a stream cannot advance past an event still invisible
	// in another scope.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('coordination-push',0))`); err != nil {
		return 0, err
	}
	var id int64
	if err := tx.QueryRow(ctx, `INSERT INTO coordination_push_events(scope_key,presence_only) VALUES($1,$2) RETURNING id`, scope, presenceOnly).Scan(&id); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_notify($1,$2)`, CoordinationChannel, scope); err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return id, nil
}

func (s *Store) LatestCoordinationPushID(ctx context.Context, scope string) (int64, error) {
	var id int64
	err := s.Pool.QueryRow(ctx, `SELECT COALESCE(MAX(id),0) FROM coordination_push_events WHERE scope_key=$1`, scope).Scan(&id)
	return id, err
}

func (s *Store) LatestCoordinationPushIDForScopes(ctx context.Context, scopes []string) (int64, error) {
	var id int64
	err := s.Pool.QueryRow(ctx, `SELECT COALESCE(MAX(id),0) FROM coordination_push_events WHERE scope_key=ANY($1::text[])`, scopes).Scan(&id)
	return id, err
}

func (s *Store) CoordinationPushEvents(ctx context.Context, scope string, after int64, limit int) ([]CoordinationPushEvent, error) {
	if limit < 1 || limit > 200 {
		limit = 200
	}
	rows, err := s.Pool.Query(ctx, `SELECT id,created_at,presence_only FROM coordination_push_events
		WHERE scope_key=$1 AND id>$2 ORDER BY id LIMIT $3`, scope, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := []CoordinationPushEvent{}
	for rows.Next() {
		var event CoordinationPushEvent
		if err := rows.Scan(&event.ID, &event.CreatedAt, &event.PresenceOnly); err != nil {
			return nil, err
		}
		events = append(events, event)
	}
	return events, rows.Err()
}

func (s *Store) CoordinationPushEventsForScopes(ctx context.Context, scopes []string, after int64, limit int) ([]CoordinationPushEvent, error) {
	if limit < 1 || limit > 200 {
		limit = 200
	}
	rows, err := s.Pool.Query(ctx, `SELECT id,created_at,presence_only FROM coordination_push_events
		WHERE scope_key=ANY($1::text[]) AND id>$2 ORDER BY id LIMIT $3`, scopes, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := []CoordinationPushEvent{}
	for rows.Next() {
		var event CoordinationPushEvent
		if err := rows.Scan(&event.ID, &event.CreatedAt, &event.PresenceOnly); err != nil {
			return nil, err
		}
		events = append(events, event)
	}
	return events, rows.Err()
}

func (s *Store) MachineSyncedRecently(ctx context.Context, scope, machine string) (bool, error) {
	var found bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_machine_syncs
		WHERE scope_key=$1 AND machine_id=$2 AND updated_at>NOW()-$3::interval)`, scope, machine, PresenceFresh).Scan(&found)
	return found, err
}
