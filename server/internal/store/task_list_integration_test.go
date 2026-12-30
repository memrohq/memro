// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestListTasksBoundedPoolUse(t *testing.T) {
	db := testdb.Pool(t)
	scope := uuid.NewString()
	for _, sql := range []string{
		`INSERT INTO coordination_tasks(id,scope_key,owner_id,repo,title,brief,state,review,created_by)
 SELECT $1::text||i, $1,'owner','shop','Task '||i,'brief',CASE WHEN i<=24 THEN 'running' ELSE 'ready' END,'human','{}'
 FROM generate_series(1,26) i`,
		`INSERT INTO coordination_task_attempts(id,task_id,idempotency_key,machine,session,kind,status,lease_expires_at,heartbeat_at)
 SELECT 'att_'||id,id,id,'host','codex:'||id,'codex','current',now()+interval '1 hour',now()
 FROM coordination_tasks WHERE scope_key=$1 AND state='running'`,
		`UPDATE coordination_tasks SET current_attempt_id='att_'||id WHERE scope_key=$1 AND state='running'`,
		// A reference to another task's attempt must never load that worker.
		`UPDATE coordination_tasks SET current_attempt_id='att_'||$1::text||'1' WHERE id=$1||'26'`,
	} {
		if _, err := db.Exec(t.Context(), sql, scope); err != nil {
			t.Fatal(err)
		}
	}
	for _, size := range []int32{4, 1} {
		t.Run(fmt.Sprintf("connections_%d", size), func(t *testing.T) {
			cfg := db.Config()
			cfg.MaxConns = size
			cfg.MinConns = 0
			pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer pool.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			before := pool.Stat().AcquireCount()
			tasks, err := New(pool).ListTasks(ctx, scope, "shop", "", "", "")
			if err != nil {
				t.Fatal(err)
			}
			if len(tasks) != 26 {
				t.Fatalf("got %d tasks", len(tasks))
			}
			used := pool.Stat().AcquireCount() - before
			t.Logf("pool acquisitions for 24 workers and 2 ready tasks: %d", used)
			if used > 3 {
				t.Errorf("wanted at most 3 pool acquisitions, got %d", used)
			}
			for _, task := range tasks {
				a := task.Attempt
				if task.State == "ready" {
					if a != nil {
						t.Errorf("unexpected attempt on %s: %+v", task.ID, a)
					}
					continue
				}
				if a == nil || a.AttemptID != "att_"+task.ID || a.Worker.Session != "codex:"+task.ID || a.Worker.Machine != "host" || a.Worker.Kind != "codex" || a.ClaimedAt.IsZero() || a.HeartbeatAt.IsZero() || !a.LeaseExpiresAt.After(a.HeartbeatAt) {
					t.Errorf("wrong attempt for %s: %+v", task.ID, a)
				}
			}
		})
	}
}
