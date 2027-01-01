// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/memrohq/memro/server/migrations"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func TestMessageReceiptScopeAndRetries(t *testing.T) {
	e := setup(t)
	_, token := e.dashboardSession(fmt.Sprintf("pickup-%d@example.com", time.Now().UnixNano()))
	_, other := e.dashboardSession(fmt.Sprintf("unrelated-%d@example.com", time.Now().UnixNano()))
	const target = "codex:receiver"
	const inbox = "inbox/" + target
	send := func(tracked bool) uuid.UUID {
		t.Helper()
		code, body := taskCall(e, token, "codex:sender", "POST", "/coordination/intent", map[string]any{"resource": inbox, "intent": "hello", "receipt_requested": tracked})
		e.must(200, code, body, "message")
		var m store.Intent
		if err := json.Unmarshal(body, &m); err != nil || m.ID == uuid.Nil || m.ReceiptRequested != tracked {
			t.Fatalf("invalid response %s", body)
		}
		return m.ID
	}
	id, ordinary := send(true), send(false)
	read := func() *time.Time {
		t.Helper()
		code, body := taskCall(e, token, "codex:sender", "GET", "/coordination/active?resource="+inbox, nil)
		e.must(200, code, body, "inbox")
		var active struct {
			Intents []store.Intent `json:"intents"`
		}
		if err := json.Unmarshal(body, &active); err != nil || len(active.Intents) != 2 {
			t.Fatalf("unexpected inbox %s", body)
		}
		var stamp *time.Time
		for _, m := range active.Intents {
			if m.ID == ordinary && (m.ReceivedAt != nil || m.ReceiptRequested) {
				t.Fatal("unexpected tracking")
			}
			if m.ID == id {
				if !m.ReceiptRequested {
					t.Fatal("missing receipt request")
				}
				stamp = m.ReceivedAt
			}
		}
		return stamp
	}
	post := func(key, session string, ids []uuid.UUID, want int) {
		t.Helper()
		code, body := taskCall(e, key, session, "POST", "/coordination/message-receipts", map[string]any{"ids": ids, "session_id": target})
		e.must(want, code, body, "message receipt")
	}
	post(token, target, nil, 400)
	post(token, target, make([]uuid.UUID, 51), 400)
	post(other, target, []uuid.UUID{id}, 204)
	post(token, "codex:elsewhere", []uuid.UUID{id}, 204)
	if read() != nil {
		t.Fatal("wrong account or session acknowledged a message")
	}
	post(token, target, []uuid.UUID{id, id, ordinary, uuid.New()}, 204)
	for _, path := range []string{"/coordination/active", "/coordination/active?resource=" + inbox} {
		for _, key := range []string{token, other} {
			code, body := taskCall(e, key, "codex:bystander", "GET", path, nil)
			e.must(200, code, body, "unrelated reader")
			var response struct {
				Intents []store.Intent `json:"intents"`
			}
			if err := json.Unmarshal(body, &response); err != nil {
				t.Fatal(err)
			}
			for _, it := range response.Intents {
				if it.ID == id && (it.ReceiptRequested || it.ReceivedAt != nil || key == other) {
					t.Fatal("receipt data leaked to an unrelated session")
				}
			}
		}
	}
	first := read()
	if first == nil {
		t.Fatal("missing pickup")
	}
	post(token, target, []uuid.UUID{id}, 204)
	if again := read(); again == nil || !again.Equal(*first) {
		t.Fatal("retry changed pickup time")
	}
}

func TestMessageReceiptMigrationReplay(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	tx, err := e.st.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	sql, err := migrations.FS.ReadFile("0102_message_receipts.sql")
	if err != nil {
		t.Fatal(err)
	}
	// A temporary shadow table keeps both partial and repeat scenarios
	// isolated from the actual database and concurrent tests.
	for i, statement := range []string{
		"CREATE TEMP TABLE coordination_intents (id int, received_at timestamptz) ON COMMIT DROP",
		"INSERT INTO coordination_intents VALUES (1, '2026-01-01T00:00:00Z')",
		string(sql), string(sql),
		"ALTER TABLE coordination_intents DROP COLUMN received_at",
		string(sql), string(sql),
	} {
		if _, err = tx.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}

		if statement == string(sql) {
			var ok bool
			if err = tx.QueryRow(ctx, "SELECT NOT receipt_requested AND CASE WHEN $1 THEN received_at IS NULL ELSE received_at='2026-01-01T00:00:00Z' END FROM coordination_intents", i > 4).Scan(&ok); err != nil || !ok {
				t.Fatalf("unexpected stored values: %v", err)
			}
		}
	}
}
