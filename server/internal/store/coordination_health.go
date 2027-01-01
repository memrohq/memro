// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// HealthSample uses a separate series per hook and OS. Missing observations
// stay absent, so an empty account never reports a fictitious zero latency.
type HealthSample struct {
	Day     string  `json:"day"`
	Metric  string  `json:"metric"`
	Value   float64 `json:"value"`
	Samples int64   `json:"samples"`
}
type CoordinationReport struct {
	Series   []HealthSample     `json:"series"`
	Sessions []string           `json:"sessions"`
	Machines []MachineFreshness `json:"machines"`
}

// RecordHealth records server decisions only. A failed diagnostic write
// cannot invalidate a completed task or turn a denied edit into an allow.
func (s *Store) RecordHealth(ctx context.Context, scope, agent, session, outcome string) {
	s.recordHealth(ctx, scope, agent, session, outcome, "")
}

func (s *Store) recordHealth(ctx context.Context, scope, agent, session, outcome, resource string) {
	ctx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer cancel()
	_, _ = s.Pool.Exec(ctx, `INSERT INTO coordination_events(scope_key,agent_id,session,outcome,resource)
 VALUES($1,$2,$3,$4,$5)`, scope, agent, sessionOrDefault(session), outcome, resource)
}

func (s *Store) CoordinationHealth(ctx context.Context, scope string, since time.Time) (CoordinationReport, error) {
	var report CoordinationReport
	// The warning timestamp and gap/recovery pair come from the database.
	// Receipt IDs from older servers carry no time and are not samples.
	rows, err := s.Pool.Query(ctx, `WITH events AS (
 SELECT (created_at AT TIME ZONE 'UTC')::date AS day,outcome,tool,
 substring(detail from '^([0-9]{1,12}) ms')::float8 AS ms
 FROM coordination_events WHERE scope_key=$1 AND created_at >= $2
 ), samples AS (
 SELECT day,'stale_block_pct' AS metric,
  100.0*count(*) FILTER(WHERE outcome='block_stale')/count(*) AS value,count(*) AS n
 FROM events WHERE outcome IN ('block','block_stale') GROUP BY day
 UNION ALL
 SELECT day,CASE WHEN outcome='warning-received' THEN 'warning_ms' ELSE 'hook/'||tool END,
 percentile_disc(0.95) WITHIN GROUP (ORDER BY ms),count(*) FROM events
 WHERE ms IS NOT NULL AND outcome IN ('warning-received','hook-timing') GROUP BY 1,2
 UNION ALL
 SELECT day,'overlap_override',count(*),count(*) FROM events WHERE outcome='overlap-override' GROUP BY day
 UNION ALL
 SELECT (occurred_at AT TIME ZONE 'UTC')::date,'lost_attempt',count(*),count(*)
 FROM coordination_task_events WHERE scope_key=$1 AND occurred_at >= $2 AND event_type='heartbeat_gap' GROUP BY 1
 UNION ALL
 SELECT (r.occurred_at AT TIME ZONE 'UTC')::date,'recovery_ms',
 percentile_disc(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM r.occurred_at-g.occurred_at)*1000),count(*)
 FROM coordination_task_events r JOIN coordination_task_events g ON g.scope_key=r.scope_key
 AND g.task_id=r.task_id AND g.attempt_id=r.attempt_id AND g.event_type='heartbeat_gap'
 AND g.occurred_at<=r.occurred_at
 WHERE r.scope_key=$1 AND r.occurred_at >= $2 AND r.event_type='recovered' GROUP BY 1
 ) SELECT to_char(day,'YYYY-MM-DD'),metric,value::float8,n FROM samples ORDER BY 1,2`, scope, since)
	if err != nil {
		return report, err
	}
	report.Series, err = pgx.CollectRows(rows, pgx.RowToStructByPos[HealthSample])
	if err != nil {
		return report, err
	}
	rows, err = s.Pool.Query(ctx, `SELECT session FROM (
 SELECT session,created_at FROM coordination_events WHERE scope_key=$1 AND created_at >= $2
 UNION ALL SELECT session,created_at FROM coordination_activity WHERE scope_key=$1 AND created_at >= $2
 UNION ALL SELECT holder_session,heartbeat_at FROM coordination_leases WHERE scope_key=$1 AND heartbeat_at >= $2
 UNION ALL SELECT actor->>'session',occurred_at FROM coordination_task_events WHERE scope_key=$1 AND occurred_at >= $2
 ) active WHERE length(session) BETWEEN 1 AND 200 GROUP BY session ORDER BY max(created_at) DESC,session LIMIT 100`, scope, since)
	if err != nil {
		return report, err
	}
	report.Sessions, err = pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return report, err
	}
	report.Machines, err = s.machineFreshness(ctx, scope)
	return report, err
}
