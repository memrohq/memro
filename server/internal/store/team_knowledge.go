// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/memrohq/memro/server/internal/domain"
)

// PromotePersonalMemoryToTeam explicitly moves one of the caller's personal
// memories into a team and project scope. The guarded update makes concurrent
// promotions fail instead of changing a memory twice.
func (s *Store) PromotePersonalMemoryToTeam(ctx context.Context, id uuid.UUID, agentID string, tenantID, teamID uuid.UUID, projectID, reason string) (*domain.Memory, error) {
	ctx = memoryTeamScope(ctx, tenantID, agentID, &teamID)
	tag, err := s.RLS.Exec(ctx, `UPDATE memories
		SET team_id=$4, project_id=$5,
			metadata=(CASE WHEN jsonb_typeof(metadata)='object' THEN metadata ELSE '{}'::jsonb END) || jsonb_build_object('team_share_reason',$6::text)
		WHERE id=$1 AND agent_id=$2 AND tenant_id=$3 AND team_id IS NULL AND memory_type <> 'profile'`,
		id, agentID, tenantID, teamID, projectID, reason)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, nil
	}
	return s.GetMemory(ctx, id, agentID, tenantID)
}

type ShareRequest struct {
	Project string    `json:"project_id"`
	Topic   string    `json:"topic"`
	All     bool      `json:"all"`
	Confirm string    `json:"confirm"`
	Undo    uuid.UUID `json:"undo"`
}
type SharePreview struct {
	Count    int            `json:"count"`
	Projects map[string]int `json:"projects"`
	Sample   []string       `json:"sample"`
	Token    string         `json:"token,omitempty"`
	Batch    *uuid.UUID     `json:"batch_id,omitempty"`
}

var ErrShareDenied = errors.New("team memory write permission required")
var ErrShareChanged = errors.New("team preview changed")

// Replacement and restore can introduce a new live row outside an undo's
// SELECT snapshot. Take this lock before reading either side of that move.
func lockShareOwner(ctx context.Context, tx pgx.Tx, agent string, tenant uuid.UUID) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('team-share:' || $1 || ':' || $2, 0))`, tenant.String(), agent)
	return err
}

// Lock membership and policy while selecting the caller's personal rows. A
// confirmation recomputes the exact preview and commits updates and audits
// together. Undo only touches this author's rows still in the specified batch.
func (s *Store) SharePersonalMemories(ctx context.Context, agent string, tenant, user, team uuid.UUID, req ShareRequest, audit AuditRecord, allowed func(string) bool) (SharePreview, error) {
	out := SharePreview{Projects: map[string]int{}, Sample: []string{}}
	ctx = memoryTeamScope(ctx, tenant, agent, &team)
	err := pgx.BeginFunc(ctx, s.RLS, func(tx pgx.Tx) error {
		if req.Undo != uuid.Nil {
			if err := lockShareOwner(ctx, tx, agent, tenant); err != nil {
				return err
			}
		}
		var role string
		err := tx.QueryRow(ctx, `SELECT role FROM tenant_members WHERE tenant_id=$1 AND user_id=$2 FOR SHARE`, team, user).Scan(&role)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrShareDenied
		}
		if err != nil {
			return err
		}
		if !allowed(role) {
			return ErrShareDenied
		}
		undo := req.Undo != uuid.Nil
		args := []any{agent, tenant, team}
		where := `agent_id=$1 AND tenant_id=$2`
		if undo {
			// The batch and team change under the same row lock. Audit times
			// cannot establish commit order across overlapping transactions.
			where += ` AND team_id=$3 AND team_share_batch=$4`
			args = append(args, req.Undo)
		} else {
			// No policy means no eligible personal rows. Use the same project and topic
			// rules as team recall, including global memories only in all/topic mode.
			where += ` AND memory_type<>'profile' AND team_id IS NULL
              AND metadata->>'source' IS DISTINCT FROM 'memro-skill' AND EXISTS (SELECT 1 FROM team_sharing p WHERE p.tenant_id=$3 AND
  CASE WHEN p.mode='all' THEN true WHEN p.mode='topics' THEN memories.topics && p.topics
  ELSE project_id IS NOT NULL AND (p.all_projects OR project_id=ANY(p.projects)) END FOR SHARE)`
			if req.Project != "" {
				where += " AND project_id=$4"
				args = append(args, req.Project)
			}
			if req.Topic != "" {
				where += " AND $4=ANY(memories.topics)"
				args = append(args, req.Topic)
			}
		}
		q := `SELECT id,coalesce(project_id,''),content,memory_type,topics FROM memories WHERE ` + where + ` ORDER BY id`
		if undo || req.Confirm != "" {
			q += " FOR UPDATE"
		}
		rows, err := tx.Query(ctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		digest := sha256.New()
		enc := json.NewEncoder(digest)
		enc.Encode([]any{agent, tenant, team, req.Project, req.Topic, req.All})
		var ids []uuid.UUID
		for rows.Next() {
			var id uuid.UUID
			var project, content, kind string
			var topics []string
			if err := rows.Scan(&id, &project, &content, &kind, &topics); err != nil {
				return err
			}
			ids = append(ids, id)
			enc.Encode([]any{id, project, content, kind, topics})
			out.Projects[project]++
			if len(out.Sample) < 3 {
				r := []rune(content)
				if len(r) > 140 {
					content = string(r[:140]) + "…"
				}
				out.Sample = append(out.Sample, content)
			}
		}
		if err := rows.Err(); err != nil {
			return err
		}
		out.Count = len(ids)
		token := fmt.Sprintf("%x", digest.Sum(nil))
		if !undo && req.Confirm == "" {
			out.Token = token
			return nil
		}
		if !undo && req.Confirm != token {
			return ErrShareChanged
		}
		// Undo also revokes the assignment from old versions, even when
		// every affected memory is archived. Restoring must stay personal.
		auditIDs := ids
		if undo {
			archived, err := tx.Query(ctx, `UPDATE memory_archive
                SET memory=memory - 'team_id' - 'team_share_batch'
                WHERE agent_id=$1 AND tenant_id=$2 AND memory->>'team_id'=$3 AND memory->>'team_share_batch'=$4
                RETURNING id`, agent, tenant, team.String(), req.Undo.String())
			if err != nil {
				return err
			}
			revoked, err := pgx.CollectRows(archived, pgx.RowTo[uuid.UUID])
			if err != nil {
				return err
			}
			auditIDs = append(auditIDs, revoked...)
		}
		if len(auditIDs) == 0 {
			return nil
		}
		batch := req.Undo
		if undo && len(ids) > 0 {
			_, err = tx.Exec(ctx, `UPDATE memories SET team_id=NULL,team_share_batch=NULL WHERE id=ANY($1) AND agent_id=$2 AND tenant_id=$3 AND team_id=$4`, ids, agent, tenant, team)
		} else if !undo {
			batch = uuid.New()
			out.Batch = &batch
			_, err = tx.Exec(ctx, `UPDATE memories SET team_id=$4,team_share_batch=$5 WHERE id=ANY($1) AND agent_id=$2 AND tenant_id=$3 AND team_id IS NULL`, ids, agent, tenant, team, batch)
		}
		if err != nil {
			return err
		}
		b := &pgx.Batch{}
		for _, id := range auditIDs {
			resource := id.String()
			audit.ResourceID = &resource
			audit.Before = map[string]any{"team_id": nil}
			audit.After = map[string]any{"team_id": team, "batch_id": batch}
			if undo {
				audit.Before, audit.After = audit.After, audit.Before
			}
			b.Queue(auditInsert, audit.args()...)
		}
		return tx.SendBatch(ctx, b).Close()
	})
	return out, err
}
