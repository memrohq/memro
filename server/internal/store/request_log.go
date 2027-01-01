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

	FirstObservedAt *time.Time
	LastMatchAt     *time.Time
	TimedCount      int64
	ElapsedUS       int64
	SearchSamples   int64
	SearchMatches   int64
}

// AddRequestCounts adds counts to request_log in one statement. Agents deleted
// in the meantime are skipped.
func (s *Store) AddRequestCounts(ctx context.Context, rows []RequestCount) error {
	if len(rows) == 0 {
		return nil
	}
	days, agents, routes, clients := make([]time.Time, len(rows)), make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows))
	statuses, counts, lasts := make([]int32, len(rows)), make([]int64, len(rows)), make([]time.Time, len(rows))
	firsts, matches := make([]*time.Time, len(rows)), make([]*time.Time, len(rows))
	timed, elapsed := make([]int64, len(rows)), make([]int64, len(rows))
	samples, hits := make([]int64, len(rows)), make([]int64, len(rows))
	for i, r := range rows {
		firsts[i], matches[i] = r.FirstObservedAt, r.LastMatchAt
		timed[i], elapsed[i] = r.TimedCount, r.ElapsedUS
		samples[i], hits[i] = r.SearchSamples, r.SearchMatches
		days[i], agents[i], routes[i], statuses[i], clients[i], counts[i], lasts[i] = r.Day, r.AgentID, r.Route, int32(r.Status), r.Client, r.Count, r.LastAt
	}
	_, err := s.Pool.Exec(ctx, `
		INSERT INTO request_log (day, agent_id, route, status, client, count, last_at,
			first_observed_at, last_match_at, timed_count, elapsed_us, search_samples, search_matches)
		SELECT (r.day AT TIME ZONE 'UTC')::date, r.agent_id, r.route, r.status, r.client, r.count, r.last_at,
			r.first_at, r.match_at, r.timed, r.elapsed, r.samples, r.hits
		FROM unnest($1::timestamptz[], $2::text[], $3::text[], $4::int[], $5::text[], $6::bigint[], $7::timestamptz[],
			$8::timestamptz[], $9::timestamptz[], $10::bigint[], $11::bigint[], $12::bigint[], $13::bigint[])
			AS r(day, agent_id, route, status, client, count, last_at, first_at, match_at, timed, elapsed, samples, hits)
		JOIN agent_identities a ON a.id = r.agent_id
		ON CONFLICT (agent_id, day, route, status, client)
		DO UPDATE SET count = request_log.count + EXCLUDED.count, last_at = GREATEST(request_log.last_at, EXCLUDED.last_at),
			first_observed_at = LEAST(request_log.first_observed_at, EXCLUDED.first_observed_at),
			last_match_at = GREATEST(request_log.last_match_at, EXCLUDED.last_match_at),
			timed_count = request_log.timed_count + EXCLUDED.timed_count,
			elapsed_us = request_log.elapsed_us + EXCLUDED.elapsed_us,
			search_samples = request_log.search_samples + EXCLUDED.search_samples,
			search_matches = request_log.search_matches + EXCLUDED.search_matches`,
		days, agents, routes, statuses, clients, counts, lasts, firsts, matches, timed, elapsed, samples, hits)
	return err
}

// PruneRequestLog deletes request counts from before the given day.
func (s *Store) PruneRequestLog(ctx context.Context, before time.Time) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM request_log WHERE day < $1::date`, before)
	return err
}
