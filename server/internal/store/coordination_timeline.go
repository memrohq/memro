// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"time"
)

// TimelineEntry is a bounded, chronological view of one coordination session.
type TimelineEntry struct {
	ID       string    `json:"id"`
	Kind     string    `json:"kind"`
	Outcome  string    `json:"outcome,omitempty"`
	Resource string    `json:"resource,omitempty"`
	Detail   string    `json:"detail,omitempty"`
	At       time.Time `json:"at"`
}

// MachineFreshness describes when each machine last reported presence.
type MachineFreshness struct {
	Machine  string    `json:"machine_id"`
	LastSync time.Time `json:"last_sync"`
	AgeSecs  float64   `json:"age_seconds"`
	Fresh    bool      `json:"fresh"`
}

// CoordinationTimeline returns a bounded session timeline and machine health
// summary from the coordination records already stored for this scope.
func (s *Store) CoordinationTimeline(ctx context.Context, scope, session string, limit int) ([]TimelineEntry, []MachineFreshness, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id,kind,outcome,resource,detail,at FROM (
		SELECT 'event_'||id::text AS id, 'hook' AS kind, outcome, resource, detail, created_at AS at
		FROM coordination_events WHERE scope_key=$1 AND session=$2
		UNION ALL
		SELECT 'claim_'||id::text,'claim','',resource,'',created_at
		FROM coordination_leases WHERE scope_key=$1 AND holder_session=$2 AND resource NOT LIKE 'agents/%'
		UNION ALL
		SELECT 'release_'||id::text,'release',coalesce(release_status,''),resource,'',released_at
		FROM coordination_leases WHERE scope_key=$1 AND holder_session=$2 AND released_at IS NOT NULL AND resource NOT LIKE 'agents/%'
		UNION ALL
		SELECT 'activity_'||id::text, kind, '', '', text, created_at
		FROM coordination_activity WHERE scope_key=$1 AND session=$2
		UNION ALL
		SELECT 'task_'||e.id::text, e.event_type, '', '', e.note, e.occurred_at
		FROM coordination_task_events e
		WHERE e.scope_key=$1 AND e.actor->>'session'=$2
	) entries ORDER BY at DESC,id DESC LIMIT $3`, scope, session, limit)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	entries := make([]TimelineEntry, 0)
	for rows.Next() {
		var entry TimelineEntry
		if err := rows.Scan(&entry.ID, &entry.Kind, &entry.Outcome, &entry.Resource, &entry.Detail, &entry.At); err != nil {
			return nil, nil, err
		}
		entries = append(entries, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	machines, err := s.machineFreshness(ctx, scope)
	return entries, machines, err
}
func (s *Store) machineFreshness(ctx context.Context, scope string) ([]MachineFreshness, error) {
	machineRows, err := s.Pool.Query(ctx, `SELECT machine_id,updated_at FROM coordination_machine_syncs WHERE scope_key=$1 ORDER BY machine_id`, scope)
	if err != nil {
		return nil, err
	}
	defer machineRows.Close()
	machines := make([]MachineFreshness, 0)
	now := time.Now()
	for machineRows.Next() {
		var machine MachineFreshness
		if err := machineRows.Scan(&machine.Machine, &machine.LastSync); err != nil {
			return nil, err
		}
		machine.AgeSecs = max(0, now.Sub(machine.LastSync).Seconds())
		machine.Fresh = now.Sub(machine.LastSync) <= PresenceFresh
		machines = append(machines, machine)
	}
	return machines, machineRows.Err()
}
