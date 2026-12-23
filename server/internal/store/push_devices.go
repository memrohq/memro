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
	rows, err := s.Pool.Query(ctx, `SELECT token FROM push_devices WHERE scope_key = $1`, scopeKey)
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
