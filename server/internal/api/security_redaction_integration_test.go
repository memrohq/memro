// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

const redactionMarker = "[REDACTED]"

func TestSyncRedactsSecretStatusBeforeStorageAndOnRead(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	const rawSecret = "memro_sk_abcdefghijklmnopqrstuvwxyz123456"
	const bearerSecret = "abcdefghijklmnopqrstuvwxyz123456"
	email := uniqueEmail("redaction")
	owner, _ := e.dashboardSession(email)
	u, err := e.st.GetUserByEmail(ctx, email, uuid.Nil)
	if err != nil || u == nil {
		t.Fatalf("get test user: %v", err)
	}
	reader := newAgent(t)
	if err := e.st.CreateIdentity(ctx, reader.id, &u.ID, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	scope := store.CoordinationScopeKey(uuid.Nil, &u.ID, owner.id)

	syncMachine := func(a agent, machine string, leases []map[string]any) []byte {
		code, body := e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{"machine_id": machine, "leases": leases}), nil)
		e.must(200, code, body, "sync "+machine)
		return body
	}
	syncMachine(owner, "machine-a", []map[string]any{{
		"resource": "repo/credentials.txt", "session": "owner-session", "intent": "api_key=" + rawSecret,
		"status": map[string]any{"summary": "Bearer abcdefghijklmnopqrstuvwxyz123456", "access_token": "ordinary-looking-secret", "input_tokens": 17, "max_tokens": 100, "token_count": 3, "details": []string{"key=" + rawSecret}},
	}})
	var storedIntent, storedStatus string
	if err := e.st.Pool.QueryRow(ctx, `SELECT intent,status::text FROM coordination_presence
		WHERE scope_key=$1 AND machine_id='machine-a' AND resource='repo/credentials.txt'`, scope).Scan(&storedIntent, &storedStatus); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(storedIntent+storedStatus, rawSecret) || strings.Contains(storedIntent+storedStatus, bearerSecret) || strings.Contains(storedIntent+storedStatus, "ordinary-looking-secret") || !strings.Contains(storedIntent+storedStatus, redactionMarker) {
		t.Fatalf("sync stored unredacted secrets: intent=%q status=%s", storedIntent, storedStatus)
	}
	var storedStatusFields map[string]any
	if err := json.Unmarshal([]byte(storedStatus), &storedStatusFields); err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]float64{"input_tokens": 17, "max_tokens": 100, "token_count": 3} {
		if got, ok := storedStatusFields[key].(float64); !ok || got != want {
			t.Fatalf("token-count field %s = %v, want %v in %s", key, storedStatusFields[key], want, storedStatus)
		}
	}

	readerBody := syncMachine(reader, "machine-b", nil)
	if strings.Contains(string(readerBody), rawSecret) || !strings.Contains(string(readerBody), "repo/credentials.txt") || !strings.Contains(string(readerBody), redactionMarker) {
		t.Fatalf("another reader saw an unredacted status: %s", readerBody)
	}

	// Simulate old state written before server redaction was enabled; reads
	// still redact it for a different member in the same account.
	if _, err := e.st.Pool.Exec(ctx, `UPDATE coordination_presence SET intent=$2,status=$3::jsonb
		WHERE scope_key=$1 AND machine_id='machine-a' AND resource='repo/credentials.txt'`,
		scope, "api_key="+rawSecret, `{"summary":"`+rawSecret+`"}`); err != nil {
		t.Fatal(err)
	}
	readerBody = syncMachine(reader, "machine-b", nil)
	if strings.Contains(string(readerBody), rawSecret) || !strings.Contains(string(readerBody), redactionMarker) {
		t.Fatalf("legacy status was returned without redaction: %s", readerBody)
	}

	var response struct {
		Presence []store.Presence `json:"presence"`
	}
	if err := json.Unmarshal(readerBody, &response); err != nil || len(response.Presence) == 0 {
		t.Fatalf("sync presence = %s, err=%v", readerBody, err)
	}
}

func TestTaskTextRedactsSecretsBeforeStorageAndOnRead(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("task-redaction"))
	const secret = "github_pat_abcdefghijklmnopqrstuvwxyz1234567890"
	code, body := e.do(nil, "", "POST", "/coordination/tasks", j(map[string]any{
		"repo": "repo", "title": "Rotate " + secret, "brief": "client_secret=" + secret,
	}), bearer(session))
	e.must(201, code, body, "create task with secret-like text")
	if strings.Contains(string(body), secret) || !strings.Contains(string(body), redactionMarker) {
		t.Fatalf("task create returned unredacted secret: %s", body)
	}
	code, body = e.do(nil, "", "GET", "/coordination/tasks?repo=repo", nil, bearer(session))
	e.must(200, code, body, "list redacted task")
	if strings.Contains(string(body), secret) || !strings.Contains(string(body), redactionMarker) {
		t.Fatalf("task list returned unredacted secret: %s", body)
	}
	var taskList struct {
		Tasks []map[string]any `json:"tasks"`
	}
	if err := json.Unmarshal(body, &taskList); err != nil || len(taskList.Tasks) != 1 {
		t.Fatalf("task list = %s, err=%v", body, err)
	}
}
