// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import "context"

// SavePushDevice registers a phone's push token for a coordination scope. The
// same token registered again (another sign-in on that phone) moves to the new scope.
func (s *Store) SavePushDevice(ctx context.Context, scopeKey, token, platform string) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO push_devices (token, scope_key, platform)
		VALUES ($1, $2, $3)
		ON CONFLICT (token) DO UPDATE SET scope_key = $2, platform = $3, updated_at = NOW()`,
		token, scopeKey, platform)
	return err
}

// DeletePushDevice removes a token; scopeKey "" removes it whatever its scope
// (the push service said it no longer exists).
func (s *Store) DeletePushDevice(ctx context.Context, scopeKey, token string) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM push_devices WHERE token = $1 AND ($2 = '' OR scope_key = $2)`, token, scopeKey)
	return err
}

// PushTokens lists the push tokens registered for a scope.
func (s *Store) PushTokens(ctx context.Context, scopeKey string) ([]string, error) {
	// A phone in its quiet hours is skipped; the window may wrap past midnight.
	rows, err := s.Pool.Query(ctx, `SELECT token FROM push_devices WHERE scope_key = $1
		AND NOT COALESCE(CASE WHEN quiet_start < quiet_end
			THEN (NOW() AT TIME ZONE quiet_tz)::time >= quiet_start AND (NOW() AT TIME ZONE quiet_tz)::time < quiet_end
			ELSE (NOW() AT TIME ZONE quiet_tz)::time >= quiet_start OR (NOW() AT TIME ZONE quiet_tz)::time < quiet_end END, false)`, scopeKey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tokens []string
	for rows.Next() {
		var t string
		if err := rows.Scan(&t); err != nil {
			return nil, err
		}
		tokens = append(tokens, t)
	}
	return tokens, rows.Err()
}

// SetPushQuietHours sets or clears (start and end nil) one phone's quiet hours.
// It reports false when the token isn't registered in this scope.
func (s *Store) SetPushQuietHours(ctx context.Context, scopeKey, token string, start, end *string, tz string) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `UPDATE push_devices SET quiet_start = $3::time, quiet_end = $4::time, quiet_tz = NULLIF($5, ''), updated_at = NOW()
		WHERE scope_key = $1 AND token = $2`, scopeKey, token, start, end, tz)
	return tag.RowsAffected() == 1, err
}
