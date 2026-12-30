// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"strings"
	"testing"
)

// ADR 0055: a launcher's agent token acts as its key under a session name the
// server chose, can't reach the person's keys or tokens, and ends when revoked.
func TestAgentTokens(t *testing.T) {
	e := setup(t)
	owner := e.person("")
	key := e.personalKey(owner)
	bearer := func(k string) map[string]string { return map[string]string{"Authorization": "Bearer " + k} }

	code, b := e.do(nil, "", "POST", "/agent-tokens", j(map[string]any{"tool": "Codex!", "launcher": "dock"}), bearer(key))
	e.must(400, code, b, "tool must be a plain name")
	code, b = e.do(nil, "", "POST", "/agent-tokens", j(map[string]any{"tool": "codex", "launcher": "dock", "ttl_seconds": 999999}), bearer(key))
	e.must(400, code, b, "ttl is capped")
	code, b = e.do(nil, "", "POST", "/agent-tokens", j(map[string]any{"tool": "codex", "launcher": "dock"}), bearer(owner.session))
	e.must(403, code, b, "a dashboard session is not a launcher key")
	code, b = e.do(nil, "", "POST", "/agent-tokens", j(map[string]any{"tool": "codex", "launcher": "dock", "workspace": "api", "repo": "memro"}), bearer(key))
	e.must(201, code, b, "issue")
	var issued struct {
		ID, Token, Session string
	}
	_ = json.Unmarshal(b, &issued)
	if !strings.HasPrefix(issued.Token, "memro_agt_") || !strings.HasPrefix(issued.Session, "codex:dock-") {
		t.Fatalf("issued = %s", b)
	}
	tok := issued.Token

	code, b = e.do(nil, "", "GET", "/auth/whoami", nil, bearer(tok))
	e.must(200, code, b, "the token authenticates")
	for _, route := range []struct{ method, path string }{{"GET", "/api-keys"}, {"POST", "/agent-tokens"}, {"GET", "/agent-tokens"}, {"GET", "/connectors"}} {
		code, b = e.do(nil, "", route.method, route.path, j(map[string]any{"tool": "codex", "launcher": "dock"}), bearer(tok))
		e.must(403, code, b, "agent token kept from "+route.path)
	}

	// The agent can't speak as another agent: header and body names are ignored.
	hdr := bearer(tok)
	hdr["X-Session-Id"] = "claude-code:lead"
	code, b = e.do(nil, "", "POST", "/coordination/intent", j(map[string]any{"resource": "inbox/codex:other", "intent": "hello", "session_id": "claude-code:lead"}), hdr)
	e.must(200, code, b, "send a message")
	var sent struct {
		SessionID string `json:"session"`
	}
	_ = json.Unmarshal(b, &sent)
	if sent.SessionID != issued.Session {
		t.Fatalf("message sent as %q, want the token's session %q", sent.SessionID, issued.Session)
	}
	code, b = e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{"leases": []any{map[string]any{"session": "claude-code:lead", "resource": "memro/a.go"}}}), bearer(tok))
	e.must(403, code, b, "sync replaces a machine's snapshot: never one agent's")
	code, b = e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{"leases": []any{map[string]any{"session": issued.Session, "resource": "memro/a.go"}}}), bearer(tok))
	e.must(403, code, b, "not even with its own session")

	code, b = e.do(nil, "", "GET", "/agent-tokens", nil, bearer(key))
	e.must(200, code, b, "the person lists tokens")
	if !strings.Contains(string(b), issued.Session) || strings.Contains(string(b), tok) {
		t.Fatalf("list shows the session, never the token: %s", b)
	}
	code, b = e.do(nil, "", "DELETE", "/agent-tokens/"+issued.ID, nil, bearer(key))
	e.must(204, code, b, "revoke")
	code, b = e.do(nil, "", "GET", "/auth/whoami", nil, bearer(tok))
	e.must(401, code, b, "a revoked token stops at once")
}
