// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

func TestCoordinationParentSessionAndHelperExpiry(t *testing.T) {
	e := setup(t)
	a, token := e.dashboardSession(fmt.Sprintf("parent-session-%d@example.com", time.Now().UnixNano()))
	parent, helper := "codex:parent", "codex:helper"

	status, body := e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "parent-test-machine",
		"leases": []map[string]any{
			{"resource": "agents/" + parent, "session": parent, "status": map[string]any{"state": "working"}},
			{"resource": "agents/" + helper, "session": helper, "status": map[string]any{"state": "working", "parent_session": parent}},
		},
	}), bearer(token))
	e.must(200, status, body, "sync parent and helper presence")

	status, body = e.do(nil, "", "GET", "/coordination/board", nil, bearer(token))
	e.must(200, status, body, "parent session board")
	var board struct {
		Claims []map[string]any `json:"claims"`
	}
	if err := json.Unmarshal(body, &board); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, claim := range board.Claims {
		if claim["session_id"] == helper {
			found = true
			if claim["parent_session"] != parent {
				t.Fatalf("helper board parent_session = %v, want %s", claim["parent_session"], parent)
			}
		}
	}
	if !found {
		t.Fatalf("helper missing from board: %s", body)
	}

	status, body = e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "parent-test-machine",
		"leases": []map[string]any{
			{"resource": "agents/" + parent, "session": parent, "status": map[string]any{"state": "working"}},
			{"resource": "agents/" + helper, "session": helper, "parent_session": parent, "status": map[string]any{"state": "working", "parent_session": parent}},
		},
	}), bearer(token))
	e.must(200, status, body, "refresh primary and helper")
	status, body = e.do(nil, "", "GET", "/coordination/board", nil, bearer(token))
	e.must(200, status, body, "primary remains on board")
	board = struct {
		Claims []map[string]any `json:"claims"`
	}{}
	if err := json.Unmarshal(body, &board); err != nil {
		t.Fatal(err)
	}
	for _, claim := range board.Claims {
		if claim["session_id"] == parent && claim["machine"] != nil && claim["parent_session"] != "" {
			t.Fatalf("primary agent got a parent: %s", body)
		}
	}

	status, body = e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "parent-test-machine",
		"leases":     []map[string]any{{"resource": "agents/" + helper, "session": helper, "parent_session": parent, "status": map[string]any{"state": "working", "parent_session": parent}}},
		"history":    []map[string]any{{"resource": "agents/" + parent, "session": parent, "status": map[string]any{"state": "finished"}}},
	}), bearer(token))
	e.must(200, status, body, "finish parent and expire helper")

	status, body = e.do(nil, "", "GET", "/coordination/board", nil, bearer(token))
	e.must(200, status, body, "board after parent finished")
	board = struct {
		Claims []map[string]any `json:"claims"`
	}{}
	if err := json.Unmarshal(body, &board); err != nil {
		t.Fatal(err)
	}
	for _, claim := range board.Claims {
		if claim["session_id"] == helper && claim["machine"] != nil {
			t.Fatalf("helper remained in live presence after parent finished: %s", body)
		}
	}
}

func TestCoordinationStaleParentExpiresHelperOnNextSync(t *testing.T) {
	e := setup(t)
	a, token := e.dashboardSession(fmt.Sprintf("stale-parent-%d@example.com", time.Now().UnixNano()))
	parent, helper := "codex:stale-parent", "codex:stale-helper"
	status, body := e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "parent-machine",
		"leases":     []map[string]any{{"resource": "agents/" + parent, "session": parent, "status": map[string]any{"state": "working"}}},
	}), bearer(token))
	e.must(200, status, body, "sync parent presence")
	status, body = e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "helper-machine",
		"leases":     []map[string]any{{"resource": "agents/" + helper, "session": helper, "parent_session": parent, "status": map[string]any{"state": "working", "parent_session": parent}}},
	}), bearer(token))
	e.must(200, status, body, "sync helper presence")
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE coordination_presence SET updated_at=NOW()-INTERVAL '1 minute' WHERE session=$1`, parent); err != nil {
		t.Fatal(err)
	}
	status, body = e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "helper-machine",
		"leases":     []map[string]any{{"resource": "agents/" + helper, "session": helper, "parent_session": parent, "status": map[string]any{"state": "working", "parent_session": parent}}},
	}), bearer(token))
	e.must(200, status, body, "expire helper with stale parent")
	status, body = e.do(nil, "", "GET", "/coordination/board", nil, bearer(token))
	e.must(200, status, body, "board after stale parent")
	var board struct {
		Claims []map[string]any `json:"claims"`
	}
	if err := json.Unmarshal(body, &board); err != nil {
		t.Fatal(err)
	}
	for _, claim := range board.Claims {
		if claim["session_id"] == helper && claim["machine"] != nil {
			t.Fatalf("helper remained live after parent went stale: %s", body)
		}
	}
}

func TestCoordinationUnknownParentGetsGracePeriod(t *testing.T) {
	e := setup(t)
	a, token := e.dashboardSession(fmt.Sprintf("unknown-parent-%d@example.com", time.Now().UnixNano()))
	const helper, missingParent = "codex:grace-helper", "codex:not-seen"
	since := time.Now().UTC().Format(time.RFC3339Nano)
	syncHelper := func() {
		t.Helper()
		status, body := e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
			"machine_id": "grace-machine",
			"leases":     []map[string]any{{"resource": "agents/" + helper, "session": helper, "parent_session": missingParent, "since": since, "status": map[string]any{"state": "working", "parent_session": missingParent}}},
		}), bearer(token))
		e.must(200, status, body, "sync helper with unknown parent")
	}
	syncHelper()
	var live int
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT count(*) FROM coordination_presence WHERE session=$1`, helper).Scan(&live); err != nil {
		t.Fatal(err)
	}
	if live != 1 {
		t.Fatalf("unknown parent helper live rows during grace = %d, want 1", live)
	}
	since = time.Now().UTC().Add(-2 * time.Minute).Format(time.RFC3339Nano)
	syncHelper()
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT count(*) FROM coordination_presence WHERE session=$1`, helper).Scan(&live); err != nil {
		t.Fatal(err)
	}
	if live != 0 {
		t.Fatalf("unknown parent helper live rows after grace = %d, want 0", live)
	}
}
