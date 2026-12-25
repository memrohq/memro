// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// CreatePairToken stores a pairing token's hash for userID (#352).
func (s *Store) CreatePairToken(ctx context.Context, hash string, userID, tenantID uuid.UUID, expires time.Time) error {
	if _, err := s.Pool.Exec(ctx, `DELETE FROM pair_tokens WHERE expires_at < NOW() - INTERVAL '1 day'`); err != nil {
		return err
	}
	_, err := s.Pool.Exec(ctx, `INSERT INTO pair_tokens (token_hash, user_id, tenant_id, expires_at) VALUES ($1, $2, $3, $4)`,
		hash, userID, tenantID, expires)
	return err
}

// RedeemPairToken uses a live, unused token once and returns whose it is.
// ok is false for an unknown, expired or already used token.
func (s *Store) RedeemPairToken(ctx context.Context, hash, deviceName string) (userID, tenantID uuid.UUID, email string, ok bool, err error) {
	err = s.Pool.QueryRow(ctx, `UPDATE pair_tokens p SET used_at = NOW(), device_name = $2
		FROM users u WHERE p.token_hash = $1 AND p.used_at IS NULL AND p.expires_at > NOW() AND u.id = p.user_id
		RETURNING p.user_id, p.tenant_id, u.email`, hash, deviceName).Scan(&userID, &tenantID, &email)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, uuid.Nil, "", false, nil
	}
	return userID, tenantID, email, err == nil, err
}

// PairTokenStatus reports whether userID's token was used, and by which device.
func (s *Store) PairTokenStatus(ctx context.Context, hash string, userID uuid.UUID) (used bool, deviceName string, found bool, err error) {
	var usedAt *time.Time
	err = s.Pool.QueryRow(ctx, `SELECT used_at, device_name FROM pair_tokens WHERE token_hash = $1 AND user_id = $2`, hash, userID).
		Scan(&usedAt, &deviceName)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, "", false, nil
	}
	return usedAt != nil, deviceName, err == nil, err
}
