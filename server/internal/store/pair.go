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

// CreatePairToken ties an unused code to the live session that issued it.
// Check it in the database even if the caller authenticated from cache.
func (s *Store) CreatePairToken(ctx context.Context, hash, issuerHash string, userID, tenantID uuid.UUID, expires time.Time) (time.Time, bool, error) {
	if _, err := s.Pool.Exec(ctx, `DELETE FROM pair_tokens WHERE expires_at < NOW() - INTERVAL '1 day'`); err != nil {
		return time.Time{}, false, err
	}
	var until time.Time
	err := s.Pool.QueryRow(ctx, `INSERT INTO pair_tokens (token_hash, user_id, tenant_id, issuer_session_id, expires_at)
		SELECT $1, user_id, tenant_id, id, LEAST(expires_at, $5)
		FROM sessions WHERE token_hash=$2 AND user_id=$3 AND tenant_id=$4 AND expires_at>NOW()
		RETURNING expires_at`, hash, issuerHash, userID, tenantID, expires).Scan(&until)
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, false, nil
	}
	return until, err == nil, err
}

type PairOwner struct {
	UserID, TenantID uuid.UUID
	Email            string
	Suspended        bool
}

// RedeemPairToken consumes the code and issues a named session in one
// transaction. A failed insert must not leave the screen reporting success.
func (s *Store) RedeemPairToken(ctx context.Context, hash, deviceName, sessionHash string, expires time.Time) (*PairOwner, error) {
	var owner PairOwner
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `UPDATE pair_tokens p SET used_at=NOW(), device_name=$2
			FROM users u, tenants t, sessions issuer
			WHERE p.token_hash=$1 AND p.used_at IS NULL AND p.expires_at>NOW()
			  AND u.id=p.user_id AND u.tenant_id=p.tenant_id AND t.id=p.tenant_id
			  AND issuer.id=p.issuer_session_id AND issuer.user_id=p.user_id
			  AND issuer.tenant_id=p.tenant_id AND issuer.expires_at>NOW()
			RETURNING p.user_id, p.tenant_id, u.email, u.suspended_at IS NOT NULL OR t.suspended_at IS NOT NULL`,
			hash, deviceName).Scan(&owner.UserID, &owner.TenantID, &owner.Email, &owner.Suspended)
		if err != nil {
			return err
		}
		if owner.Suspended {
			return errPairSuspended
		}
		_, err = tx.Exec(ctx, `INSERT INTO sessions (id,user_id,tenant_id,token_hash,expires_at,paired_device_name)
			VALUES ($1,$2,$3,$4,$5,$6)`, uuid.New(), owner.UserID, owner.TenantID, sessionHash, expires, deviceName)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if errors.Is(err, errPairSuspended) {
		return &owner, nil
	}
	if err != nil {
		return nil, err
	}
	return &owner, nil
}

var errPairSuspended = errors.New("pairing account suspended")

// PairedDevice identifies one sign-in, even when several phones share a name.
type PairedDevice struct {
	ID         uuid.UUID `json:"id"`
	DeviceName string    `json:"device_name"`
	PairedAt   time.Time `json:"paired_at"`
	ExpiresAt  time.Time `json:"expires_at"`
	Current    bool      `json:"current"`
}

func (s *Store) PairedDevices(ctx context.Context, userID, tenantID uuid.UUID, currentHash string) ([]PairedDevice, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id,paired_device_name,created_at,expires_at,token_hash=$3
		FROM sessions WHERE user_id=$1 AND tenant_id=$2 AND paired_device_name IS NOT NULL
		AND expires_at>NOW() ORDER BY created_at DESC,id`, userID, tenantID, currentHash)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[PairedDevice])
}

func (s *Store) RevokePairedDevice(ctx context.Context, userID, tenantID, id uuid.UUID) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `DELETE FROM sessions WHERE user_id=$1 AND tenant_id=$2 AND id=$3
		AND paired_device_name IS NOT NULL AND expires_at>NOW()`, userID, tenantID, id)
	return tag.RowsAffected() == 1, err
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
