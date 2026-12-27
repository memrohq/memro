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

// AgentToken is one agent's credential from a launcher (ADR 0055).
type AgentToken struct {
	ID          uuid.UUID  `json:"id"`
	ParentKeyID uuid.UUID  `json:"-"`
	Session     string     `json:"session"`
	Launcher    string     `json:"launcher"`
	Workspace   string     `json:"workspace"`
	Repo        string     `json:"repo"`
	CreatedAt   time.Time  `json:"created_at"`
	ExpiresAt   time.Time  `json:"expires_at"`
	RevokedAt   *time.Time `json:"revoked_at,omitempty"`
	// ParentKeyHash authenticates the token as its launcher's key; never serialized.
	ParentKeyHash string `json:"-"`
}

func (s *Store) CreateAgentToken(ctx context.Context, t AgentToken, hash string) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO agent_tokens (id, token_hash, parent_key_id, session, launcher, workspace, repo, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, t.ID, hash, t.ParentKeyID, t.Session, t.Launcher, t.Workspace, t.Repo, t.ExpiresAt)
	return err
}

// AgentTokenByHash is a live token whose launcher key is live too, or nil.
func (s *Store) AgentTokenByHash(ctx context.Context, hash string) (*AgentToken, error) {
	var t AgentToken
	err := s.Pool.QueryRow(ctx, `SELECT t.id, t.parent_key_id, t.session, t.launcher, t.workspace, t.repo, t.created_at, t.expires_at, k.key_hash
		FROM agent_tokens t JOIN api_keys k ON k.id = t.parent_key_id
		WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.expires_at > NOW() AND k.revoked_at IS NULL`, hash).
		Scan(&t.ID, &t.ParentKeyID, &t.Session, &t.Launcher, &t.Workspace, &t.Repo, &t.CreatedAt, &t.ExpiresAt, &t.ParentKeyHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &t, err
}

// ListAgentTokens lists the live tokens a person's keys issued.
func (s *Store) ListAgentTokens(ctx context.Context, agentID string) ([]AgentToken, error) {
	rows, err := s.Pool.Query(ctx, `SELECT t.id, t.session, t.launcher, t.workspace, t.repo, t.created_at, t.expires_at
		FROM agent_tokens t JOIN api_keys k ON k.id = t.parent_key_id
		WHERE k.agent_id = $1 AND t.revoked_at IS NULL AND t.expires_at > NOW() AND k.revoked_at IS NULL
		ORDER BY t.created_at DESC LIMIT 200`, agentID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (AgentToken, error) {
		var t AgentToken
		err := row.Scan(&t.ID, &t.Session, &t.Launcher, &t.Workspace, &t.Repo, &t.CreatedAt, &t.ExpiresAt)
		return t, err
	})
}

// RevokeAgentToken ends one of a person's tokens; false when there is no such live token.
func (s *Store) RevokeAgentToken(ctx context.Context, agentID string, id uuid.UUID) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `UPDATE agent_tokens t SET revoked_at = NOW() FROM api_keys k
		WHERE t.id = $1 AND k.id = t.parent_key_id AND k.agent_id = $2 AND t.revoked_at IS NULL`, id, agentID)
	return tag.RowsAffected() == 1, err
}
