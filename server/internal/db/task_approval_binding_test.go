package db_test

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/migrations"
)

func TestMigration0060TaskApprovalBinding(t *testing.T) {
	url := os.Getenv("MEMRO_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("MEMRO_TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := db.Open(ctx, url, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	// Only temporary tables are visible. Reproduce the pre-upgrade columns
	// used by the migration without touching tasks in the shared test DB.
	_, err = tx.Exec(ctx, `
		SET LOCAL search_path = pg_temp;
		CREATE TEMP TABLE users (id uuid);
		CREATE TEMP TABLE sessions (id uuid, user_id uuid);
		CREATE TEMP TABLE coordination_tasks (id text, scope_key text DEFAULT 'team', reviewer text,
			current_attempt_id text, state text, review text, approved_by text, updated_at timestamptz, result jsonb);
		CREATE TEMP TABLE coordination_task_attempts (id text, task_id text, kind text, machine text, session text, status text);
		CREATE TEMP TABLE coordination_task_export_tokens (used_at timestamptz, expires_at timestamptz);
		CREATE TEMP TABLE coordination_task_events (id text, task_id text, scope_key text, who text,
			event_type text, attempt_id text, from_state text, to_state text, note text);
		INSERT INTO users VALUES ('11111111-1111-4111-8111-111111111111');
		INSERT INTO sessions SELECT '22222222-2222-4222-8222-222222222222', id FROM users;
		INSERT INTO coordination_tasks (id, reviewer, current_attempt_id, state, review, result) VALUES
			('human', 'session:22222222-2222-4222-8222-222222222222', 'a1', 'approved', 'human', NULL),
			('opaque', 'dashboard', 'a2', 'running', 'human', NULL),
			('auto', NULL, 'a3', 'approved', 'none', '{"commit":"abc123","verification":{"commit":"abc123"}}'),
			('landing', NULL, 'a4', 'landing', 'human', NULL);
		INSERT INTO coordination_task_attempts VALUES
			('a1', 'human', 'hosted_workspace', 'workspace:box', 'memro-hosted:human', 'completed'),
			('a2', 'opaque', 'codex', 'host-a', 'codex:worker', 'current'),
			('a3', 'auto', 'hosted_workspace', 'workspace:box', 'memro-hosted:auto', 'completed'),
			('a4', 'landing', 'hosted_workspace', 'workspace:box', 'memro-hosted:landing', 'completed');
		INSERT INTO coordination_task_export_tokens VALUES (NULL, NOW() + INTERVAL '1 minute');
	`)
	if err != nil {
		t.Fatal(err)
	}
	sql, err := migrations.FS.ReadFile("0060_task_approval_binding.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, string(sql)); err != nil {
		t.Fatal(err)
	}
	var ok bool
	err = tx.QueryRow(ctx, `SELECT
		(SELECT reviewer = (SELECT id::text FROM users) AND state='review_required' FROM coordination_tasks WHERE id='human')
		AND (SELECT reviewer='dashboard' AND state='needs_attention' FROM coordination_tasks WHERE id='opaque')
		AND (SELECT status='expired' AND worker_principal IS NULL FROM coordination_task_attempts WHERE id='a2')
		AND (SELECT approved_commit='abc123' AND worker_principal='workspace:box' FROM coordination_task_attempts WHERE id='a3')
		AND (SELECT state='needs_attention' FROM coordination_tasks WHERE id='landing')
		AND (SELECT used_at IS NOT NULL FROM coordination_task_export_tokens)
		AND (SELECT count(*)=3 FROM coordination_task_events WHERE who='system')`).Scan(&ok)
	if err != nil || !ok {
		t.Fatalf("legacy task migration did not preserve the approval boundary: %v", err)
	}
}
