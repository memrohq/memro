// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type consolidation struct {
	id      uuid.UUID
	content string
}

// Only a complete final Lesson: line is reusable on its own. Compare it
// verbatim so a number, a negation or a qualification changes the group.
// Ordinary short episodes retain the existing chronological digest.
const lessonKeySQL = `COALESCE(substring(rtrim(m.content, E' \t\r\n') FROM '(?:^|\n)(Lesson: [^\r\n]*[^[:space:]])$'), '')`

// An updates edge can be recorded before its source takes effect. Use
// the same time window as validityFilter for both evidence and lessons.
const noActiveReplacementSQL = `NOT EXISTS (
 SELECT 1 FROM memory_relations r JOIN memories src ON src.id=r.source_memory_id
 WHERE r.target_memory_id=m.id AND r.relation_type='updates'
   AND src.tenant_id=m.tenant_id AND src.agent_id=m.agent_id AND src.team_id IS NULL
   AND (src.project_id IS NULL OR src.project_id=m.project_id)
   AND (src.fact_status IS NULL OR src.fact_status='confirmed')
   AND src.id<>m.id
   AND COALESCE(src.valid_from,src.event_date,src.document_date,src.created_at)
       BETWEEN COALESCE(m.valid_from,m.event_date,m.document_date,m.created_at) AND NOW()
   AND (src.valid_until IS NULL OR src.valid_until>NOW()))`

// Limit ranking to the lesson lines touched by this batch. Count distinct
// incidents with a window so a project with many unrelated lessons never
// joins every episode back to every group. Plain digests still count repeats.
const episodeSQL = `
WITH touched AS MATERIALIZED (
 SELECT DISTINCT COALESCE(m.project_id, '') AS project, ` + lessonKeySQL + ` AS lesson
 FROM memories m
 WHERE m.agent_id=$1 AND m.tenant_id=$2 AND m.id=ANY($4::uuid[])
   AND m.team_id IS NULL AND m.memory_type='episodic' AND char_length(m.content)<=$5
), episodes AS (
 SELECT m.id, m.content, m.created_at, COALESCE(m.project_id, '') AS project,
        ` + lessonKeySQL + ` AS lesson
 FROM memories m
 WHERE m.agent_id=$1 AND m.tenant_id=$2 AND m.memory_type='episodic'
   AND m.team_id IS NULL AND COALESCE(m.project_id,'')=ANY(ARRAY(SELECT project FROM touched))
   AND char_length(m.content)<=$5
   AND ` + lessonKeySQL + ` = ANY(ARRAY(SELECT lesson FROM touched))
   AND (m.fact_status IS NULL OR m.fact_status='confirmed')
   AND m.valid_from IS NULL AND m.valid_until IS NULL
   AND COALESCE(m.event_date,m.document_date,m.created_at)<=NOW()
   AND m.created_at > NOW()-INTERVAL '30 days' AND COALESCE(m.confidence,1)>0.1
   AND NOT EXISTS (SELECT 1 FROM memory_relations r
                   WHERE r.source_memory_id=m.id AND r.relation_type='derives')
   AND ` + noActiveReplacementSQL + `
), ranked AS (
 SELECT e.*, row_number() OVER (PARTITION BY project,lesson,content ORDER BY created_at,id) AS occurrence
 FROM episodes e
), counted AS (
 SELECT r.*, count(*) FILTER (WHERE lesson='' OR occurrence=1) OVER (PARTITION BY project,lesson) AS n
 FROM ranked r
), prior AS MATERIALIZED (
 SELECT DISTINCT ON (COALESCE(m.project_id,''),m.content) COALESCE(m.project_id,'') AS project, m.content AS lesson, m.id,
   (m.fact_status IS NULL OR m.fact_status='confirmed')
   AND m.valid_from IS NULL AND m.valid_until IS NULL
   AND ` + noActiveReplacementSQL + ` AS current
 FROM memories m
 WHERE m.agent_id=$1 AND m.tenant_id=$2 AND COALESCE(m.project_id,'')=ANY(ARRAY(SELECT project FROM touched))
   AND m.team_id IS NULL AND m.visibility='private' AND m.memory_type='semantic'
   AND m.source='evolve' AND m.author_type='system' AND m.content<>''
   AND m.content=ANY(ARRAY(SELECT lesson FROM touched))
 ORDER BY COALESCE(m.project_id,''),m.content,m.created_at DESC,m.id
)
SELECT e.id,e.content,e.project,e.lesson,p.id
FROM counted e JOIN touched USING(project,lesson) LEFT JOIN prior p USING(project,lesson)
WHERE (p.id IS NULL AND e.n>=3) OR p.current
ORDER BY e.project,e.lesson, CASE WHEN e.lesson<>'' THEN e.occurrence END,
 e.created_at,e.id LIMIT $3`

func consolidateEpisodes(ctx context.Context, tx pgx.Tx, agent string, tenant uuid.UUID, changed []uuid.UUID) ([]consolidation, []uuid.UUID, bool, error) {
	if len(changed) == 0 {
		return nil, []uuid.UUID{}, false, nil
	}
	rows, err := tx.Query(ctx, episodeSQL, agent, tenant, maxEvolveEpisodes+1, changed, maxEpisodeChars)
	if err != nil {
		return nil, nil, false, err
	}
	type group struct {
		project, lesson string
		existing        *uuid.UUID
		ids             []uuid.UUID
		contents        []string
	}
	var groups []*group
	var g *group
	count := 0
	for rows.Next() {
		count++
		if count > maxEvolveEpisodes {
			break
		}
		var id uuid.UUID
		var content, project, lesson string
		var existing *uuid.UUID
		if err := rows.Scan(&id, &content, &project, &lesson, &existing); err != nil {
			rows.Close()
			return nil, nil, false, err
		}
		if g == nil || g.project != project || g.lesson != lesson {
			g = &group{project: project, lesson: lesson, existing: existing}
			groups = append(groups, g)
		}
		g.ids = append(g.ids, id)
		g.contents = append(g.contents, content)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, false, err
	}
	var created []consolidation
	involved := []uuid.UUID{}
	for _, g := range groups {
		var id uuid.UUID
		if g.existing != nil {
			id = *g.existing
		} else {
			// Distinct episode texts sort first. A partial final group waits for the next batch.
			if len(g.ids) < 3 {
				continue
			}
			id = uuid.New()
			text := g.lesson
			if text == "" {
				text = summaryPrefix + strings.Join(g.contents, "; ")
			}
			if _, err := tx.Exec(ctx, `INSERT INTO memories (id,agent_id,tenant_id,content,memory_type,visibility,
				created_at,document_date,last_accessed_at,confidence,entity_tags,relationship_types,project_id,source,author_type)
				VALUES ($1,$2,$3,$4,'semantic','private',NOW(),NOW(),NOW(),0.9,'{}','{}',NULLIF($5,''),'evolve','system')`,
				id, agent, tenant, text, g.project); err != nil {
				return nil, nil, false, err
			}
			created = append(created, consolidation{id, text})
		}
		if _, err := tx.Exec(ctx, `INSERT INTO memory_relations (id,tenant_id,source_memory_id,target_memory_id,relation_type,confidence,created_by)
			SELECT gen_random_uuid(),$1,src,$2,'derives',0.8,$3 FROM unnest($4::uuid[]) src`, tenant, id, agent, g.ids); err != nil {
			return nil, nil, false, err
		}
		// A lesson omits incident details. Preserve their original weight.
		if g.lesson == "" {
			if _, err := tx.Exec(ctx, `UPDATE memories SET confidence=COALESCE(confidence,1.0)*0.5 WHERE id=ANY($1)`, g.ids); err != nil {
				return nil, nil, false, err
			}
		}
		involved = append(involved, g.ids...)
	}
	return created, involved, count > maxEvolveEpisodes, nil
}
