// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
)

var errLocalOccupied = errors.New("local setup requires an empty database or its original active key")

// local-init runs via docker compose exec -T after migrations. The launcher
// keeps its random key across retries. Nothing secret goes into argv or logs.
func runLocalInit() error {
	if len(os.Args) != 2 || os.Getenv("MEMRO_LOCAL_INIT") != "1" || os.Getenv("DATABASE_URL") == "" {
		return errors.New("local-init requires explicit local setup and DATABASE_URL")
	}
	key, err := readLocalKey(os.Stdin)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pool, err := db.Open(ctx, os.Getenv("DATABASE_URL"), 1, 0)
	if err != nil {
		return errors.New("local database unavailable")
	}
	defer pool.Close()
	id, err := initLocal(ctx, pool, key)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(os.Stdout, id)
	return err
}

func readLocalKey(r io.Reader) (string, error) {
	raw, err := io.ReadAll(io.LimitReader(r, 64))
	key := strings.TrimSuffix(string(raw), "\n")
	data, decodeErr := base64.RawURLEncoding.Strict().DecodeString(strings.TrimPrefix(key, auth.APIKeyPrefix))
	if err != nil || !strings.HasPrefix(key, auth.APIKeyPrefix) || len(key) != len(auth.APIKeyPrefix)+43 || decodeErr != nil || len(data) != 32 {
		return "", errors.New("expected one local API key on stdin")
	}
	return key, nil
}

func initLocal(ctx context.Context, pool *pgxpool.Pool, key string) (string, error) {
	const email = "owner@memro.invalid"
	tenant := domain.DefaultTenantID
	hash := auth.HashToken(key)
	tx, err := pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	// Serialize first use with signups and SDK registrations, including when
	// the tables have no rows to lock. No HTTP request invokes this command.
	if _, err := tx.Exec(ctx, "LOCK TABLE users, agent_identities, api_keys IN SHARE ROW EXCLUSIVE MODE"); err != nil {
		return "", err
	}
	var existing string
	err = tx.QueryRow(ctx, `SELECT a.id FROM api_keys k JOIN agent_identities a ON a.id=k.agent_id
 JOIN users u ON u.id=a.user_id WHERE k.key_hash=$1 AND k.revoked_at IS NULL AND k.team_id IS NULL
 AND u.email=$2 AND k.tenant_id=$3 AND a.tenant_id=$3 AND u.tenant_id=$3`, hash, email, tenant).Scan(&existing)
	if err == nil {
		return existing, tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	var occupied bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM users) OR EXISTS(SELECT FROM agent_identities)
 OR EXISTS(SELECT FROM api_keys)`).Scan(&occupied); err != nil {
		return "", err
	}
	if occupied {
		return "", errLocalOccupied
	}
	id, _, err := auth.GenerateKeyPair()
	if err != nil {
		return "", err
	}
	user := uuid.New()
	if _, err := tx.Exec(ctx, "INSERT INTO users(id,email,tenant_id) VALUES ($1,$2,$3)", user, email, tenant); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, "INSERT INTO agent_identities(id,user_id,tenant_id,created_at) VALUES ($1,$2,$3,NOW())", id, user, tenant); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO api_keys(id,tenant_id,agent_id,name,prefix,key_hash)
 VALUES ($1,$2,$3,'Local Memro',$4,$5)`, uuid.New(), tenant, id, key[:len(auth.APIKeyPrefix)+6], hash); err != nil {
		return "", err
	}
	return id, tx.Commit(ctx)
}
