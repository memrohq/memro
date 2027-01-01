// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestOptionalPickupNeverApprovesOrDropsATurn(t *testing.T) {
	t.Setenv("MEMRO_HOME", t.TempDir())
	const session = "codex:peer"
	receipts := make(chan string, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/coordination/active" {
			json.NewEncoder(w).Encode(map[string]any{"intents": []map[string]any{
				{"resource": "inbox/" + session, "id": "abc", "session_id": "user", "intent": "yes", "receipt_requested": true},
				{"resource": "inbox/" + session, "id": "ordinary", "session_id": "agent", "intent": "hello"},
			}})
			return
		}
		var body struct {
			IDs []string `json:"ids"`
		}
		if r.URL.Path != "/coordination/message-receipts" || r.Header.Get("X-Session-Id") != session || json.NewDecoder(r.Body).Decode(&body) != nil || len(body.IDs) != 1 {
			t.Error("unexpected receipt")
			w.WriteHeader(400)
			return
		}
		receipts <- body.IDs[0]
		w.WriteHeader(503)
	}))
	defer server.Close()
	m := memro{api: server.URL, key: "test", client: server.Client()}
	if msgs, err := m.answers(context.Background(), session, false); err != nil || len(msgs) > 0 || len(receipts) > 0 {
		t.Fatal("agent message counted as approval")
	}
	if msgs, err := m.answers(context.Background(), session, true); err != nil || len(msgs) != 2 || len(receipts) != 1 || <-receipts != "abc" {
		t.Fatal("lost message or incorrect pickup")
	}
	if msgs, err := m.answers(context.Background(), session, true); err != nil || len(msgs) > 0 || len(receipts) > 0 {
		t.Fatal("duplicate pickup")
	}
}
