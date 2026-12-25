// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

// #293: one list of what's waiting on the person, and quiet hours per phone.
func TestInboxAndQuietHours(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	a := newAgent(t)
	if err := e.st.CreateIdentity(ctx, a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	status := func(session string, st map[string]any) {
		code, b := e.do(&a, "v2", "POST", "/coordination/claim", j(map[string]any{"resource": "agents/" + session, "session_id": session, "intent": "status", "status": st}), nil)
		e.must(200, code, b, "status "+session)
	}
	status("claude-code:win", map[string]any{"v": 1, "state": "waiting_for_you", "state_since": "2026-12-25T10:00:00Z", "machine": "WIN-PC",
		"request_id": "req-1", "action_digest": "sha256:abc", "approval": map[string]any{"tool": "Bash", "summary": "npm test"},
		"run_id": "run-1", "agent_id": "ag-1", "generation": 3})
	status("codex:mac", map[string]any{"v": 1, "state": "waiting_for_you", "state_since": "2026-12-25T09:00:00Z", "machine": "Mac", "question": "Which DB?",
		"conflicts": []any{map[string]any{"with": "claude-code:win", "files": []any{map[string]any{"path": "memro/a.go", "lines": "1-3"}}}}})
	status("gemini:linux", map[string]any{"v": 1, "state": "working", "state_since": "2026-12-25T08:00:00Z", "results": map[string]any{"tests": map[string]any{"command": "go test ./...", "ok": false}}})
	status("codex:done", map[string]any{"v": 1, "state": "finished", "state_since": "2026-12-25T07:00:00Z", "question": "old"})

	code, b := e.do(&a, "v2", "GET", "/coordination/inbox", nil, nil)
	e.must(200, code, b, "inbox")
	var got struct {
		Items []store.InboxItem `json:"items"`
	}
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	kinds := ""
	for _, it := range got.Items {
		kinds += it.Kind + ":" + it.Session + " "
	}
	if kinds != "approval:claude-code:win question:codex:mac conflict:codex:mac tests_failed:gemini:linux " {
		t.Fatalf("inbox = %s", kinds)
	}
	ap := got.Items[0]
	if ap.Approval == nil || ap.Approval.RequestID != "req-1" || ap.Approval.ActionDigest != "sha256:abc" || ap.Detail != "npm test" || len(ap.Remote) == 0 {
		t.Fatalf("approval item = %+v", ap)
	}

	// Quiet hours: a window around now silences the phone; clearing it restores push.
	code, b = e.do(&a, "v2", "POST", "/devices", j(map[string]any{"token": "phone-q", "platform": "ios"}), nil)
	e.must(204, code, b, "register")
	scope := store.CoordinationScopeKey(uuid.Nil, nil, a.id)
	tokens := func() int {
		ts, err := e.st.PushTokens(ctx, scope)
		if err != nil {
			t.Fatal(err)
		}
		return len(ts)
	}
	now := time.Now().UTC()
	quiet := func(start, end, tz string) int {
		code, _ := e.do(&a, "v2", "PUT", "/devices/quiet-hours", j(map[string]any{"token": "phone-q", "start": start, "end": end, "time_zone": tz}), nil)
		return code
	}
	if c := quiet(now.Add(-time.Hour).Format("15:04"), now.Add(time.Hour).Format("15:04"), "UTC"); c != 204 || tokens() != 0 {
		t.Fatalf("quiet now: code %d, tokens %d", c, tokens())
	}
	if c := quiet(now.Add(2*time.Hour).Format("15:04"), now.Add(3*time.Hour).Format("15:04"), "UTC"); c != 204 || tokens() != 1 {
		t.Fatalf("quiet later: code %d, tokens %d", c, tokens())
	}
	if c := quiet("", "", ""); c != 204 || tokens() != 1 {
		t.Fatalf("cleared: code %d", c)
	}
	for _, bad := range [][3]string{{"25:00", "07:00", "UTC"}, {"22:00", "22:00", "UTC"}, {"22:00", "07:00", "Not/AZone"}} {
		if c := quiet(bad[0], bad[1], bad[2]); c != 400 {
			t.Fatalf("accepted %v: %d", bad, c)
		}
	}
	code, b = e.do(&a, "v2", "PUT", "/devices/quiet-hours", j(map[string]any{"token": "someone-else", "start": "22:00", "end": "07:00", "time_zone": "UTC"}), nil)
	e.must(404, code, b, "unknown device")
}
