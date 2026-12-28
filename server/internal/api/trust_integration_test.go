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
