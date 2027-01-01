// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// ObservationWindow includes both UTC calendar dates.
type ObservationWindow struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

type OperationSummary struct {
	Requests     int64      `json:"requests"`
	Successes    int64      `json:"successes"`
	ClientErrors int64      `json:"client_errors"`
	ServerErrors int64      `json:"server_errors"`
	Timed        int64      `json:"timed"`
	MeanMS       *float64   `json:"mean_ms"`
	LastAt       *time.Time `json:"last_at"`
}

type AgentObservations struct {
	ObservationWindow
	Writes      OperationSummary `json:"writes"`
	Searches    OperationSummary `json:"searches"`
	WithResults int64            `json:"with_results"`
	Empty       int64            `json:"empty"`
	Unknown     int64            `json:"unknown"`
	LastMatchAt *time.Time       `json:"last_match_at"`
}

// Identity-level totals include all clients of this identity. Never return
// client strings, per-request records, prompts, memory IDs or content.
func (s *Store) AgentObservability(ctx context.Context, tenant uuid.UUID, id string, window ObservationWindow) (AgentObservations, error) {
	out := AgentObservations{ObservationWindow: window}
	rows, err := s.Pool.Query(ctx, `
		SELECT r.route IN ('GET /search','GET /search/temporal') AS search,
			sum(r.count), coalesce(sum(r.count) FILTER (WHERE r.status BETWEEN 200 AND 299),0),
			coalesce(sum(r.count) FILTER (WHERE r.status BETWEEN 400 AND 499),0),
			coalesce(sum(r.count) FILTER (WHERE r.status BETWEEN 500 AND 599),0),
			sum(r.timed_count), sum(r.elapsed_us)::float8 / nullif(sum(r.timed_count),0)::float8 / 1000,
			max(r.last_at), sum(r.search_samples), sum(r.search_matches), max(r.last_match_at)
		FROM request_log r JOIN agent_identities a ON a.id=r.agent_id
		WHERE a.tenant_id=$1 AND r.agent_id=$2 AND r.day BETWEEN $3::date AND $4::date
			AND r.route IN ('POST /memory','POST /memories/batch','GET /search','GET /search/temporal')
		GROUP BY 1`, tenant, id, window.Start, window.End)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var search bool
		var op OperationSummary
		var samples, hits int64
		var last *time.Time
		if err := rows.Scan(&search, &op.Requests, &op.Successes, &op.ClientErrors, &op.ServerErrors, &op.Timed, &op.MeanMS, &op.LastAt, &samples, &hits, &last); err != nil {
			return out, err
		}
		if search {
			out.Searches = op
			out.WithResults, out.Empty, out.Unknown = hits, samples-hits, op.Successes-samples
			out.LastMatchAt = last
		} else {
			out.Writes = op
		}
	}
	return out, rows.Err()
}

type Activation struct {
	ObservationWindow
	Signups          int64 `json:"signups"`
	AgentActive      int64 `json:"agent_active"`
	Saved            int64 `json:"saved"`
	MatchedAfterSave int64 `json:"matched_after_save"`
	Day7Eligible     int64 `json:"day_7_eligible"`
	Day7Active       int64 `json:"day_7_active"`
}

// Count a signup once even when it has multiple identities. The save and
// later match must belong to the same identity. No claim is made about
// which particular memory was retrieved. Exclude dashboard-only use.
func (s *Store) Activation(ctx context.Context, window ObservationWindow) (Activation, error) {
	out := Activation{ObservationWindow: window}
	err := s.Pool.QueryRow(ctx, `
		WITH cohort AS (
			SELECT u.id, (u.created_at AT TIME ZONE 'UTC')::date AS signup
			FROM users u WHERE u.tenant_id=$1
			AND u.created_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
			AND u.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'UTC')
			AND NOT EXISTS (SELECT 1 FROM platform_admins p WHERE p.user_id=u.id)
		), per_agent AS (
			SELECT c.id, c.signup, a.id AS agent, count(r.day)>0 AS active,
				min(r.first_observed_at) FILTER (WHERE r.route IN ('POST /memory','POST /memories/batch')) AS saved,
				max(r.last_match_at) AS matched, bool_or(r.day=c.signup+7) AS returned
			FROM cohort c LEFT JOIN agent_identities a ON a.user_id=c.id AND a.tenant_id=$1
			LEFT JOIN request_log r ON r.agent_id=a.id AND r.day BETWEEN c.signup AND $3::date
				AND r.status BETWEEN 200 AND 299 AND r.first_observed_at IS NOT NULL
				AND split_part(r.client,' ',1) IN ('api_key','signature','workspace_run')
				AND r.route IN ('POST /memory','POST /memories/batch','GET /search','GET /search/temporal')
			GROUP BY c.id,c.signup,a.id
		), per_user AS (
			SELECT id,signup,bool_or(active) AS active,bool_or(saved IS NOT NULL) AS saved,
				bool_or(matched > saved) AS recalled, bool_or(returned) AS returned
			FROM per_agent GROUP BY id,signup
		)
		SELECT count(*),count(*) FILTER (WHERE active),count(*) FILTER (WHERE saved),
			count(*) FILTER (WHERE recalled),count(*) FILTER (WHERE signup+7 < $3::date),
			count(*) FILTER (WHERE signup+7 < $3::date AND returned)
		FROM per_user`, uuid.Nil, window.Start, window.End).Scan(&out.Signups, &out.AgentActive, &out.Saved, &out.MatchedAfterSave, &out.Day7Eligible, &out.Day7Active)
	return out, err
}
