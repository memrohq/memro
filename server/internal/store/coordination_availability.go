// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

type WorkingInterval struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

type WorkingHours map[string][]WorkingInterval

type CoordinationPersonAvailability struct {
	UserID       uuid.UUID    `json:"user_id"`
	Timezone     string       `json:"timezone"`
	WorkingHours WorkingHours `json:"working_hours"`
	Away         bool         `json:"away"`
	AwayUntil    *time.Time   `json:"away_until,omitempty"`
	AwayMessage  string       `json:"away_message,omitempty"`
	UpdatedAt    time.Time    `json:"updated_at"`
}

func (s *Store) SetCoordinationPersonAvailability(ctx context.Context, tenantID, userID uuid.UUID, timezone string, workingHours WorkingHours, away bool, awayUntil *time.Time, awayMessage string) error {
	if workingHours == nil {
		workingHours = WorkingHours{}
	}
	raw, err := json.Marshal(workingHours)
	if err != nil {
		return err
	}
	_, err = s.Pool.Exec(ctx, `INSERT INTO coordination_person_availability(tenant_id,user_id,timezone,working_hours,away,away_until,away_message)
		VALUES($1,$2,$3,$4::jsonb,$5,$6,$7)
		ON CONFLICT(tenant_id,user_id) DO UPDATE SET timezone=EXCLUDED.timezone,working_hours=EXCLUDED.working_hours,
		away=EXCLUDED.away,away_until=EXCLUDED.away_until,away_message=EXCLUDED.away_message,updated_at=NOW()`,
		tenantID, userID, timezone, raw, away, awayUntil, awayMessage)
	return err
}

func (s *Store) CoordinationProjectAvailabilities(ctx context.Context, project CoordinationProject) ([]CoordinationPersonAvailability, error) {
	rows, err := s.Pool.Query(ctx, `SELECT a.user_id,a.timezone,a.working_hours,a.away,a.away_until,a.away_message,a.updated_at
		FROM coordination_person_availability a
		JOIN coordination_projects p ON p.tenant_id=a.tenant_id AND p.repo_id=$2
		WHERE a.tenant_id=$1 AND (a.user_id=p.owner_user_id OR (p.sharing_enabled AND EXISTS(
			SELECT 1 FROM coordination_project_members m WHERE m.tenant_id=p.tenant_id AND m.repo_id=p.repo_id AND m.user_id=a.user_id)))
		ORDER BY a.user_id`, project.TenantID, project.RepoID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []CoordinationPersonAvailability{}
	for rows.Next() {
		var item CoordinationPersonAvailability
		var raw []byte
		if err := rows.Scan(&item.UserID, &item.Timezone, &raw, &item.Away, &item.AwayUntil, &item.AwayMessage, &item.UpdatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(raw, &item.WorkingHours); err != nil {
			return nil, err
		}
		if item.WorkingHours == nil {
			item.WorkingHours = WorkingHours{}
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) CoordinationAwayUsers(ctx context.Context, tenantID uuid.UUID, userIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	away := map[uuid.UUID]bool{}
	if len(userIDs) == 0 {
		return away, nil
	}
	rows, err := s.Pool.Query(ctx, `SELECT user_id FROM coordination_person_availability
		WHERE tenant_id=$1 AND user_id=ANY($2::uuid[]) AND away AND (away_until IS NULL OR away_until>NOW())`, tenantID, userIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		away[id] = true
	}
	return away, rows.Err()
}
