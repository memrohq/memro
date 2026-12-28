// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"strings"
	"testing"
)

// #496 (ADR 0055): an agent's trust level comes from its credential. A status
// can't claim one, and audit rows record it.
func TestTrustLevels(t *testing.T) {
	e := setup(t)
	owner := e.person("")
	key := e.personalKey(owner)
	bearer := func(k string) map[string]string { return map[string]string{"Authorization": "Bearer " + k} }

	code, b := e.do(nil, "", "POST", "/agent-tokens", j(map[string]any{"tool": "codex", "launcher": "dock"}), bearer(key))
	e.must(201, code, b, "issue an agent token")
	var issued struct{ Token, Session string }
	_ = json.Unmarshal(b, &issued)

	status := func(cred, session string) string {
		h := bearer(cred)
		h["X-Session-Id"] = session
		code, b := e.do(nil, "", "POST", "/coordination/claim", j(map[string]any{"resource": "agents/" + session, "session_id": session, "intent": "working",
			"status": map[string]any{"state": "working", "trust": "isolated"}, "ttl_seconds": 300}), h)
		e.must(200, code, b, "status")
		code, b = e.do(nil, "", "GET", "/coordination/active?resource=agents/"+session, nil, bearer(key))
		e.must(200, code, b, "read status")
		var active struct {
			Claims []struct {
				Status struct{ Trust string } `json:"status"`
			} `json:"claims"`
		}
		_ = json.Unmarshal(b, &active)
		if len(active.Claims) == 0 {
			t.Fatalf("no status for %s: %s", session, b)
		}
		return active.Claims[0].Status.Trust
	}
	if got := status(key, "claude-code:shared"); got != "declared" {
		t.Fatalf("shared key, forged 'isolated': trust %q, want declared", got)
	}
	if got := status(issued.Token, issued.Session); got != "authenticated" {
		t.Fatalf("agent token: trust %q, want authenticated", got)
	}

	e.keySave(key, "Invoices round to whole cents", "", "semantic")
	var trust string
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT trust FROM audit_log WHERE action = 'memory.create' ORDER BY created_at DESC LIMIT 1`).Scan(&trust); err != nil || !strings.EqualFold(trust, "declared") {
		t.Fatalf("audit trust = %q, %v", trust, err)
	}
}

// Codex on #534: a status relayed by a machine's local coordinator can't prove a level.
func TestRelayedStatusHasNoTrust(t *testing.T) {
	e := setup(t)
	owner := e.person("")
	key := e.personalKey(owner)
	h := map[string]string{"Authorization": "Bearer " + key, "X-Session-Id": "local:mac"}
	code, b := e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{"machine_id": "mac",
		"leases": []any{map[string]any{"session": "codex:relayed", "resource": "agents/codex:relayed", "intent": "working",
			"status": map[string]any{"state": "working", "trust": "authenticated"}}},
		"history": []any{map[string]any{"session": "codex:history", "resource": "agents/codex:history", "intent": "finished",
			"status": map[string]any{"state": "finished", "trust": "isolated", "tests": json.Number("12345678901234567891")}}}}), h)
	e.must(200, code, b, "sync")
	var stored string
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT status::text FROM coordination_leases WHERE holder_session='codex:history'`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(stored, `"trust"`) || !strings.Contains(stored, "12345678901234567891") {
		t.Fatalf("relayed history card = %s, want no trust and its other fields intact", stored)
	}
	code, b = e.do(nil, "", "GET", "/coordination/active", nil, map[string]string{"Authorization": "Bearer " + key})
	e.must(200, code, b, "active")
	if strings.Contains(string(b), `"trust"`) {
		t.Fatalf("relayed status kept a trust level: %s", b)
	}
	if !strings.Contains(string(b), "codex:relayed") {
		t.Fatalf("relayed agent missing: %s", b)
	}
}
