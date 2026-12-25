// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// activityRetention is how long agent activity is kept for the live view.
const activityRetention = 24 * time.Hour

// Activity is one line of what a `memro run` agent did or said.
type Activity struct {
	ID      int64     `json:"id"`
	Session string    `json:"session"`
	Kind    string    `json:"kind"` // "prompt", "step" or "message"
	Text    string    `json:"text"`
	At      time.Time `json:"t"`
}

// ShareActivity reports whether the scope chose to share agent activity (off by default).
func (s *Store) ShareActivity(ctx context.Context, scopeKey string) (bool, error) {
	var on bool
	err := s.Pool.QueryRow(ctx, `SELECT share_activity FROM coordination_settings WHERE scope_key = $1`, scopeKey).Scan(&on)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return on, err
}

// SetShareActivity turns sharing on or off; off deletes what was shared.
func (s *Store) SetShareActivity(ctx context.Context, scopeKey string, on bool) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_settings (scope_key, share_activity, updated_at) VALUES ($1, $2, NOW())
		ON CONFLICT (scope_key) DO UPDATE SET share_activity = $2, updated_at = NOW()`, scopeKey, on); err != nil {
		return err
	}
	if !on {
		if _, err := tx.Exec(ctx, `DELETE FROM coordination_activity WHERE scope_key = $1`, scopeKey); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// AddActivity records activity lines, only while the scope shares activity:
// checked in the same statement, so a line can't slip in after sharing is off.
func (s *Store) AddActivity(ctx context.Context, scopeKey string, items []Activity) (bool, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var on bool
	if err := tx.QueryRow(ctx, `SELECT share_activity FROM coordination_settings WHERE scope_key = $1 FOR SHARE`, scopeKey).Scan(&on); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, err
	}
	if !on {
		return false, nil
	}
	for _, a := range items {
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_activity (scope_key, session, kind, text) VALUES ($1, $2, $3, $4)`,
			scopeKey, sessionOrDefault(a.Session), a.Kind, a.Text); err != nil {
			return false, err
		}
	}
	return true, tx.Commit(ctx)
}

// ActivityOf lists a session's activity from the last day, oldest first, at most limit lines (the newest).
func (s *Store) ActivityOf(ctx context.Context, scopeKey, session string, limit int) ([]Activity, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id, session, kind, text, created_at FROM (
			SELECT * FROM coordination_activity
			WHERE scope_key = $1 AND session = $2 AND created_at > NOW() - $3::interval
			ORDER BY created_at DESC, id DESC LIMIT $4
		) newest ORDER BY created_at, id`, scopeKey, session, activityRetention, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Activity{}
	for rows.Next() {
		var a Activity
		if err := rows.Scan(&a.ID, &a.Session, &a.Kind, &a.Text, &a.At); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}
