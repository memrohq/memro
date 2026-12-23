// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"time"
)

// RequestCount is one row of request_log's counts: requests by one agent, on
// one day, to one route, that ended with one status, from one client.
type RequestCount struct {
	Day     time.Time
	AgentID string
	Route   string
	Status  int
	Client  string
	Count   int64
	LastAt  time.Time
}

// AddRequestCounts adds counts to request_log in one statement. Agents deleted
// in the meantime are skipped.
func (s *Store) AddRequestCounts(ctx context.Context, rows []RequestCount) error {
	if len(rows) == 0 {
		return nil
	}
	days, agents, routes, clients := make([]time.Time, len(rows)), make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows))
	statuses, counts, lasts := make([]int32, len(rows)), make([]int64, len(rows)), make([]time.Time, len(rows))
	for i, r := range rows {
		days[i], agents[i], routes[i], statuses[i], clients[i], counts[i], lasts[i] = r.Day, r.AgentID, r.Route, int32(r.Status), r.Client, r.Count, r.LastAt
	}
	_, err := s.Pool.Exec(ctx, `
		INSERT INTO request_log (day, agent_id, route, status, client, count, last_at)
		SELECT r.day::date, r.agent_id, r.route, r.status, r.client, r.count, r.last_at
		FROM unnest($1::timestamptz[], $2::text[], $3::text[], $4::int[], $5::text[], $6::bigint[], $7::timestamptz[])
			AS r(day, agent_id, route, status, client, count, last_at)
		JOIN agent_identities a ON a.id = r.agent_id
		ON CONFLICT (agent_id, day, route, status, client)
		DO UPDATE SET count = request_log.count + EXCLUDED.count, last_at = GREATEST(request_log.last_at, EXCLUDED.last_at)`,
		days, agents, routes, statuses, clients, counts, lasts)
	return err
}

// PruneRequestLog deletes request counts from before the given day.
func (s *Store) PruneRequestLog(ctx context.Context, before time.Time) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM request_log WHERE day < $1::date`, before)
	return err
}
