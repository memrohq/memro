// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Replay the three #661 witnesses in blood/model/cloud.blood. The gate
// holds only a row lock. It never changes the lease or its timestamps.
func TestHeartbeatWaitsPastExpiry(t *testing.T) {
	for _, tc := range []struct{ label, a, b string }{
		{"parent", "repo/file", "repo"},
		{"child", "repo", "repo/file"},
		{"shared", "repo/file", "repo/file"},
	} {
		t.Run(tc.label, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			db := New(testdb.Pool(t))
			scope := CoordinationScopeKey(uuid.New(), nil, "")
			first, err := db.ClaimLease(ctx, scope, tc.a, "agent", "A", "first", time.Second)
			if err != nil || !first.Granted {
				t.Fatalf("claim A: %v %v", first, err)
			}
			gate, err := db.Pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer gate.Rollback(context.Background())
			var pid int
			if err := gate.QueryRow(ctx, "SELECT pg_backend_pid() FROM coordination_leases WHERE id=$1 FOR UPDATE", first.LeaseID).Scan(&pid); err != nil {
				t.Fatal(err)
			}

			// Observe the actual wait chain instead of guessing when a query
			// has started. Before the fix B finishes without waiting on A.
			waiter := func(blocker int, done <-chan error) int {
				t.Helper()
				for {
					var waiting int
					err := gate.QueryRow(ctx, `SELECT COALESCE((SELECT pid FROM pg_locks
                        WHERE NOT granted AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1), 0)`, blocker).Scan(&waiting)
					if err != nil {
						t.Fatal(err)
					}
					if waiting != 0 {
						return waiting
					}
					select {
					case err := <-done:
						if err != nil {
							t.Fatal(err)
						}
						return 0
					case <-time.After(5 * time.Millisecond):
					}
				}
			}
			beat := make(chan error, 1)
			go func() {
				// Exercise both addressing modes. The supplied path must
				// never override the actual path for a lease-ID heartbeat.
				var id *uuid.UUID
				resource := tc.a
				if tc.label == "child" {
					id, resource = first.LeaseID, "unrelated"
				}
				_, err := db.HeartbeatLease(ctx, scope, "agent", "A", id, resource, time.Minute)
				beat <- err
			}()
			writer := waiter(pid, beat)
			if writer == 0 {
				t.Fatal("heartbeat missed gate")
			}
			if _, err := gate.Exec(ctx, "SELECT pg_sleep(GREATEST(0, extract(epoch from ($1::timestamptz - clock_timestamp())) + 0.02))", first.ExpiresAt); err != nil {
				t.Fatal(err)
			}

			other := make(chan error, 1)
			go func() {
				if tc.label == "shared" {
					holder, err := db.HoldResource(ctx, scope, tc.b, "agent", "B", "shared", "second", time.Minute)
					if err == nil && holder != nil {
						err = fmt.Errorf("shared B denied by %v", holder)
					}
					other <- err
					return
				}
				second, err := db.ClaimLease(ctx, scope, tc.b, "agent", "B", "second", time.Minute)
				if err == nil && !second.Granted {
					err = fmt.Errorf("B denied by %v", second)
				}
				other <- err
			}()
			queued := waiter(writer, other) != 0
			if err := gate.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			if err := <-beat; !errors.Is(err, ErrLeaseNotFound) {
				t.Errorf("late heartbeat returned %v, want ErrLeaseNotFound", err)
			}
			if queued {
				if err := <-other; err != nil {
					t.Fatal(err)
				}
			} else {
				t.Error("competing grant did not wait for heartbeat")
			}
			var live int
			err = db.Pool.QueryRow(ctx, `SELECT
              (SELECT count(*) FROM coordination_leases WHERE scope_key=$1 AND released_at IS NULL AND expires_at>NOW()) +
              (SELECT count(*) FROM coordination_intents WHERE scope_key=$1 AND mode='shared' AND expires_at>NOW())`, scope).Scan(&live)
			if err != nil {
				t.Fatal(err)
			}
			if live != 1 {
				t.Fatalf("incompatible live holders after heartbeat: %d, want 1", live)
			}
		})
	}
}

// A successful grant must still be renewable by either supported selector.
func TestHeartbeatLiveLease(t *testing.T) {
	ctx := t.Context()
	db := New(testdb.Pool(t))
	scope := CoordinationScopeKey(uuid.New(), nil, "")
	const file = "src/live.go"
	grant, err := db.ClaimLease(ctx, scope, file, "agent", "A", "edit", time.Minute)
	if err != nil || !grant.Granted {
		t.Fatalf("claim: %v %v", grant, err)
	}
	if _, err := db.HeartbeatLease(ctx, scope, "agent", "B", nil, file, time.Minute); !errors.Is(err, ErrLeaseNotFound) {
		t.Fatalf("wrong session: %v", err)
	}
	byPath, err := db.HeartbeatLease(ctx, scope, "agent", "A", nil, file, 2*time.Minute)
	if err != nil || !byPath.After(*grant.ExpiresAt) {
		t.Fatalf("by path: %v %v", byPath, err)
	}
	byID, err := db.HeartbeatLease(ctx, scope, "agent", "A", grant.LeaseID, "", 3*time.Minute)
	if err != nil || !byID.After(*byPath) {
		t.Fatalf("by ID: %v %v", byID, err)
	}
	if err := db.ReleaseLease(ctx, scope, "agent", "A", grant.LeaseID, "", "completed"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.HeartbeatLease(ctx, scope, "agent", "A", grant.LeaseID, "", time.Minute); !errors.Is(err, ErrLeaseNotFound) {
		t.Fatalf("released lease: %v", err)
	}
}
