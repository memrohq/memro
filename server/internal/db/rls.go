// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type rlsScopeKey struct{}
type rlsTxKey struct{ pool *RLSPool }

// RLSScope is the tenant and agent visible to a single database transaction.
// TeamID allows the team rows already authorized by the API middleware.
type RLSScope struct {
	TenantID uuid.UUID
	AgentID  string
	TeamID   uuid.UUID
	Bypass   bool
	Actor    string
	Reason   string
}

// WithRLSScope binds a request's memory scope to its context. The database
// adapter applies it with transaction-local settings for each operation.
func WithRLSScope(ctx context.Context, tenantID uuid.UUID, agentID string, teamID *uuid.UUID) context.Context {
	scope := RLSScope{TenantID: tenantID, AgentID: agentID}
	if teamID != nil {
		scope.TeamID = *teamID
	}
	return context.WithValue(ctx, rlsScopeKey{}, scope)
}

// WithRLSBypass marks an audited system operation that must scan or update
// memories across agents. A non-empty actor and reason are required.
func WithRLSBypass(ctx context.Context, actor, reason string) context.Context {
	return context.WithValue(ctx, rlsScopeKey{}, RLSScope{Bypass: true, Actor: actor, Reason: reason})
}

func scopeFrom(ctx context.Context) (RLSScope, bool) {
	s, ok := ctx.Value(rlsScopeKey{}).(RLSScope)
	return s, ok
}

type scopedTx struct {
	tx     pgx.Tx
	scope  RLSScope
	scoped bool
}

// Rebinding a callback context must never silently run queries with the
// previous tenant's settings, or with an inherited system bypass.
func txFrom(ctx context.Context, pool *RLSPool) (pgx.Tx, error) {
	bound, ok := ctx.Value(rlsTxKey{pool: pool}).(scopedTx)
	if !ok {
		return nil, nil
	}
	if scope, scoped := scopeFrom(ctx); scoped != bound.scoped || scope != bound.scope {
		return nil, errors.New("cannot change RLS scope inside Within")
	}
	return bound.tx, nil
}

// RLSPool runs each operation in a transaction after setting a transaction-
// local tenant/agent scope. Code without a scope sees no rows under FORCE RLS.
type RLSPool struct{ pool *pgxpool.Pool }

func NewRLSPool(pool *pgxpool.Pool) *RLSPool { return &RLSPool{pool: pool} }

// Within starts one scoped transaction for several related operations. Calls
// made through this RLSPool with the callback context reuse that transaction,
// so tenant settings are applied once for the whole operation.
func (p *RLSPool) Within(ctx context.Context, fn func(context.Context) error) error {
	if tx, err := txFrom(ctx, p); err != nil {
		return err
	} else if tx != nil {
		return fn(ctx)
	}
	tx, err := p.begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	scope, scoped := scopeFrom(ctx)
	txCtx := context.WithValue(ctx, rlsTxKey{pool: p}, scopedTx{tx, scope, scoped})
	if err := fn(txCtx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (p *RLSPool) begin(ctx context.Context) (pgx.Tx, error) {
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	scope, ok := scopeFrom(ctx)
	if !ok {
		return tx, nil
	}
	if scope.Bypass {
		if scope.Actor == "" || scope.Reason == "" {
			_ = tx.Rollback(ctx)
			return nil, errors.New("RLS bypass requires an actor and reason")
		}
		if _, err := tx.Exec(ctx, `SELECT set_config('memro.rls_bypass','on',true)`); err != nil {
			_ = tx.Rollback(ctx)
			return nil, err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO audit_log (agent_id, tenant_id, action, actor_type, source, reason)
			VALUES ($1, $2, 'rls.bypass', 'system', 'database', $3)`, scope.Actor, uuid.Nil, scope.Reason); err != nil {
			_ = tx.Rollback(ctx)
			return nil, fmt.Errorf("audit RLS bypass: %w", err)
		}
		return tx, nil
	}
	if scope.AgentID == "" {
		_ = tx.Rollback(ctx)
		return nil, errors.New("RLS request scope requires an agent")
	}
	var teamID string
	if scope.TeamID != uuid.Nil {
		teamID = scope.TeamID.String()
	}
	if _, err := tx.Exec(ctx, `SELECT set_config('memro.tenant_id',$1,true),
		set_config('memro.agent_id',$2,true), set_config('memro.team_id',$3,true)`, scope.TenantID.String(), scope.AgentID, teamID); err != nil {
		_ = tx.Rollback(ctx)
		return nil, err
	}
	return tx, nil
}

func (p *RLSPool) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if tx, err := txFrom(ctx, p); err != nil {
		return pgconn.CommandTag{}, err
	} else if tx != nil {
		return tx.Exec(ctx, sql, args...)
	}
	tx, err := p.begin(ctx)
	if err != nil {
		return pgconn.CommandTag{}, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, sql, args...)
	if err != nil {
		return tag, err
	}
	return tag, tx.Commit(ctx)
}

func (p *RLSPool) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	if tx, err := txFrom(ctx, p); err != nil {
		return nil, err
	} else if tx != nil {
		return tx.Query(ctx, sql, args...)
	}
	tx, err := p.begin(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		_ = tx.Rollback(ctx)
		return nil, err
	}
	return &rlsRows{Rows: rows, tx: tx, ctx: ctx}, nil
}

func (p *RLSPool) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	if tx, err := txFrom(ctx, p); err != nil {
		return errorRow{err: err}
	} else if tx != nil {
		return tx.QueryRow(ctx, sql, args...)
	}
	tx, err := p.begin(ctx)
	if err != nil {
		return errorRow{err: err}
	}
	return rlsRow{row: tx.QueryRow(ctx, sql, args...), tx: tx, ctx: ctx}
}

func (p *RLSPool) Begin(ctx context.Context) (pgx.Tx, error) {
	if tx, err := txFrom(ctx, p); err != nil {
		return nil, err
	} else if tx != nil {
		return nil, errors.New("cannot begin an RLS transaction inside Within")
	}
	return p.begin(ctx)
}

func (p *RLSPool) CopyFrom(ctx context.Context, table pgx.Identifier, columns []string, src pgx.CopyFromSource) (int64, error) {
	if tx, err := txFrom(ctx, p); err != nil {
		return 0, err
	} else if tx != nil {
		return tx.CopyFrom(ctx, table, columns, src)
	}
	tx, err := p.begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	n, err := tx.CopyFrom(ctx, table, columns, src)
	if err != nil {
		return n, err
	}
	return n, tx.Commit(ctx)
}

type rlsRows struct {
	pgx.Rows
	tx     pgx.Tx
	ctx    context.Context
	closed bool
}

func (r *rlsRows) Next() bool {
	if r.closed {
		return false
	}
	if r.Rows.Next() {
		return true
	}
	r.Close()
	return false
}

func (r *rlsRows) Close() {
	if r.closed {
		return
	}
	r.closed = true
	r.Rows.Close()
	if r.Rows.Err() != nil {
		_ = r.tx.Rollback(r.ctx)
	} else {
		_ = r.tx.Commit(r.ctx)
	}
}

type rlsRow struct {
	row pgx.Row
	tx  pgx.Tx
	ctx context.Context
}

func (r rlsRow) Scan(dest ...any) error {
	err := r.row.Scan(dest...)
	if err != nil {
		_ = r.tx.Rollback(r.ctx)
		return err
	}
	return r.tx.Commit(r.ctx)
}

type errorRow struct{ err error }

func (r errorRow) Scan(...any) error { return r.err }
