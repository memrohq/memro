// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestBypassAuditKey(t *testing.T) {
	at := time.Unix(300, 0)
	key := bypassAuditID("system:a", "quota", at)
	if key != bypassAuditID("system:a", "quota", at.Add(299*time.Second)) {
		t.Fatal("same window changed id")
	}
	if key == bypassAuditID("system:a", "quota", at.Add(300*time.Second)) || key == bypassAuditID("system:b", "quota", at) || key == bypassAuditID("system:a", "upkeep", at) {
		t.Fatal("different windows, actors or reasons coalesced")
	}
}

type finishedRows struct{ pgx.Rows }

func (finishedRows) Next() bool { return false }
func (finishedRows) Close()     {}
func (finishedRows) Err() error { return nil }

type failedCommit struct{ pgx.Tx }

func (failedCommit) Commit(context.Context) error { return pgx.ErrTxCommitRollback }

func TestRLSRowsReportsCommitFailure(t *testing.T) {
	rows := &rlsRows{Rows: finishedRows{}, tx: failedCommit{}, ctx: t.Context()}
	if _, err := pgx.CollectRows(rows, pgx.RowTo[int]); !errors.Is(err, pgx.ErrTxCommitRollback) {
		t.Fatalf("collect error = %v", err)
	}
	rows.Close()
	if !errors.Is(rows.Err(), pgx.ErrTxCommitRollback) {
		t.Fatal("lost commit error on repeated close")
	}
}
