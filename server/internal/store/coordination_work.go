// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// TeamWorkDay contains additive counts. Divide after filtering, so a day
// with one block carries less weight than a day with a hundred blocks.
type TeamWorkDay struct {
	Day       string `json:"day"`
	Project   string `json:"project"`
	Person    string `json:"person"`
	Completed int64  `json:"completed"`
	Landed    int64  `json:"landed"`
	Merged    int64  `json:"merged"`
	Conflicts int64  `json:"conflicts"`
	Premerge  int64  `json:"premerge"`
	Resolved  int64  `json:"resolved"`
	Blocks    int64  `json:"blocks"`
	Stale     int64  `json:"stale"`
}

// TeamWork aggregates before returning data to the dashboard. The recent
// events feed is capped and may be dominated by unrelated hook timings.
// Empty person/project keys are deliberately unattributed, never wildcards.
func (s *Store) TeamWork(ctx context.Context, scope string, since, until time.Time) ([]TeamWorkDay, error) {
	rows, err := s.Pool.Query(ctx, validPRNotices+`, merges AS (
  SELECT DISTINCT ON (lower(intent)) at, split_part(intent,'/',5) AS project, agent_id
  FROM valid WHERE intent LIKE 'merged %'
  ORDER BY lower(intent),at,agent_id='',agent_id
 ), finished AS (
  SELECT DISTINCT ON (e.task_id) e.occurred_at AS at, t.repo, e.actor->>'user_id' AS person,
   COALESCE(t.result->>'commit','') <> '' AS landed
  FROM coordination_task_events e JOIN coordination_tasks t ON t.id=e.task_id AND t.scope_key=e.scope_key
  WHERE e.scope_key=$1 AND e.occurred_at BETWEEN $2 AND $3
    AND e.to_state='completed' AND e.from_state IS DISTINCT FROM 'completed'
  ORDER BY e.task_id,e.occurred_at,e.id
 ), observations AS (
  SELECT at,repo AS project,person,'' AS agent_id,'completed' AS kind,landed FROM finished
  UNION ALL
  SELECT at,project,NULL,agent_id,'merged',false FROM merges
  UNION ALL
  SELECT created_at,CASE WHEN position('/' IN resource)>1 THEN split_part(resource,'/',1) ELSE '' END,
   NULL,agent_id,outcome,false
  FROM coordination_events WHERE scope_key=$1 AND created_at BETWEEN $2 AND $3
   AND outcome IN ('warn','shared-edit','conflict-pair-notified','push-overlap-warned',
                   'unclaimed-write','deny','git-deny','overlap-resolved','block','block_stale')
 )
 SELECT to_char(o.at AT TIME ZONE 'UTC','YYYY-MM-DD'),o.project,COALESCE(o.person,a.user_id::text,''),
  count(*) FILTER (WHERE kind='completed'), count(*) FILTER (WHERE landed),
  count(*) FILTER (WHERE kind='merged'),
  count(*) FILTER (WHERE kind IN ('warn','shared-edit','conflict-pair-notified','push-overlap-warned','unclaimed-write','deny','git-deny')),
  count(*) FILTER (WHERE kind IN ('conflict-pair-notified','push-overlap-warned')),
  count(*) FILTER (WHERE kind='overlap-resolved'),
  count(*) FILTER (WHERE kind IN ('block','block_stale')),count(*) FILTER (WHERE kind='block_stale')
 FROM observations o LEFT JOIN agent_identities a ON a.id=o.agent_id
 GROUP BY 1,2,3 ORDER BY 1,2,3`, scope, since, until, PresenceFresh)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[TeamWorkDay])
}
