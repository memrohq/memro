// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"maps"
	"strings"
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

func TestInboxHonorsProjectIntentVisibility(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	outsider := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, member, true)
	code, body := taskCall(e, owner.key, "codex:one", "POST", "/coordination/claim", map[string]any{
		"resource": "agents/codex:one", "repo_id": repoID,
		"status": map[string]any{"v": 1, "state": "waiting_for_you", "machine": "laptop",
			"task": "private task", "request_id": "request", "action_digest": "digest",
			"approval": map[string]any{"tool": "Bash", "summary": "private action"},
			"results":  map[string]any{"tests": map[string]any{"command": "private test", "ok": false}}},
	})
	e.must(200, code, body, "claim project agent status")
	get := func(user teammate, want int) []store.InboxItem {
		t.Helper()
		code, body := taskCall(e, user.key, "codex:reader", "GET", "/coordination/inbox?repo_id="+repoID, nil)
		e.must(want, code, body, "read project inbox")
		if want != 200 {
			return nil
		}
		var result struct{ Items []store.InboxItem }
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatal(err)
		}
		return result.Items
	}
	get(outsider, 403)
	if items := get(member, 200); len(items) != 1 || items[0].Kind != "question" || items[0].Detail != "" || items[0].Task != "" || items[0].Approval != nil || items[0].Machine != "laptop" || items[0].Repo != "memro" {
		t.Fatalf("restricted project should only show waiting status: %+v", items)
	}
	code, body = taskCall(e, owner.key, "codex:one", "PUT", "/coordination/projects/"+repoID, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true, "share_intents": true,
	})
	e.must(200, code, body, "enable shared project intents")
	if items := get(member, 200); len(items) != 2 || items[0].Kind != "approval" || items[0].Detail != "private action" || items[1].Detail != "private test" {
		t.Fatalf("opted-in project did not show details: %+v", items)
	}
	// A notice sent while sharing is enabled should follow the current
	// privacy setting when the recipient reads it later.
	code, body = taskCall(e, member.key, "codex:two", "POST", "/coordination/conflict-notice", map[string]any{
		"repo_id": repoID, "other_session": "codex:one", "resource": "memro/cart.go", "message": "private branch and ranges",
	})
	e.must(200, code, body, "send project conflict notice")
	items := get(owner, 200)
	if len(items) != 3 || items[1].Kind != "person_conflict" || !strings.Contains(items[1].Detail, "private branch and ranges") {
		t.Fatalf("missing shared notice: %+v", items)
	}
	noticeID := items[1].ID
	code, body = taskCall(e, owner.key, "codex:one", "PUT", "/coordination/projects/"+repoID, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true, "share_intents": false,
	})
	e.must(200, code, body, "disable shared project intents")
	if items := get(owner, 200); len(items) != 2 || items[1].ID != noticeID || items[1].Resource == "" || strings.Contains(items[1].Detail, "private branch") {
		t.Fatalf("restricted project should preserve the notice without its message: %+v", items)
	}
}

func TestInboxSyncedApprovalTargetsExactRequest(t *testing.T) {
	e := setup(t)
	email := uniqueEmail("synced-inbox")
	person, session := e.dashboardSession(email)
	key := e.createKey(session)
	user, err := e.st.GetUserByEmail(context.Background(), email, uuid.Nil)
	if err != nil || user == nil {
		t.Fatalf("load owner: %v", err)
	}
	const machine, window = "runner-1", "claude-code:work"
	status := map[string]any{
		"state": "waiting_for_you", "machine": "Office", "agent_id": person.id, "owner_id": user.ID.String(),
		"run_id": "run-1", "session_id": window, "generation": "generation-1", "attempt_id": "attempt-2",
		"request_id": "request-1", "action_digest": "digest-1", "approval": map[string]string{"tool": "Bash", "summary": "npm test"},
	}
	sync := func() {
		code, body := e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{
			"machine_id": machine, "leases": []map[string]any{{"resource": "agents/" + window, "session": window, "status": status}},
		}), commandBearer(key))
		e.must(200, code, body, "sync machine")
	}
	read := func() []store.InboxItem {
		code, body := e.do(nil, "", "GET", "/coordination/inbox", nil, commandBearer(session))
		e.must(200, code, body, "read from another device")
		var got struct{ Items []store.InboxItem }
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatal(err)
		}
		return got.Items
	}
	sync()
	items := read()
	if len(items) != 1 || items[0].Approval == nil || items[0].Machine != "Office" {
		t.Fatalf("missing synced request: %+v", items)
	}
	var cmd map[string]any
	if err := json.Unmarshal(items[0].Remote, &cmd); err != nil {
		t.Fatal(err)
	}
	cmd["command_id"], cmd["action"], cmd["expires_at"] = uuid.NewString(), "approve", time.Now().Add(time.Minute).UnixMilli()
	cmd["request_id"], cmd["action_digest"] = items[0].Approval.RequestID, items[0].Approval.ActionDigest
	// An API key can publish a card, but only a signed-in person can answer it.
	code, body := e.do(nil, "", "POST", "/coordination/commands", j(cmd), commandBearer(key))
	e.must(403, code, body, "runner key cannot approve")
	for _, tc := range []struct {
		field string
		value any
		want  int
	}{
		{"expires_at", time.Now().Add(-time.Minute).UnixMilli(), 400},
		{"expires_at", time.Now().Add(time.Hour).UnixMilli(), 400},
		{"action_digest", "", 400},
		{"action_digest", "digest-2", 409},
		{"machine_id", "another-machine", 409},
		{"attempt_id", "attempt-1", 409},
		{"generation", "previous", 409},
	} {
		invalid := maps.Clone(cmd)
		invalid[tc.field], invalid["command_id"] = tc.value, uuid.NewString()
		code, body = e.do(nil, "", "POST", "/coordination/commands", j(invalid), commandBearer(session))
		e.must(tc.want, code, body, "reject invalid "+tc.field)
	}
	code, body = e.do(nil, "", "POST", "/coordination/commands", j(cmd), commandBearer(session))
	e.must(200, code, body, "answer exact synced prompt")
	code, retry := e.do(nil, "", "POST", "/coordination/commands", j(cmd), commandBearer(session))
	e.must(200, code, retry, "same answer is idempotent")
	if string(body) != string(retry) {
		t.Fatal("identical retry changed receipt")
	}
	opposite := maps.Clone(cmd)
	opposite["action"] = "deny"
	code, body = e.do(nil, "", "POST", "/coordination/commands", j(opposite), commandBearer(session))
	e.must(409, code, body, "cannot change a queued answer under the same command ID")
	status["request_id"] = "request-2"
	sync()
	// The request changed after enqueue and before the first runner poll.
	poll := func() []map[string]any {
		t.Helper()
		code, body := e.do(nil, "", "GET", "/coordination/commands?machine_id="+machine, nil, commandBearer(key))
		e.must(200, code, body, "poll pending answers")
		var got struct{ Commands []map[string]any }
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatal(err)
		}
		return got.Commands
	}
	if got := poll(); len(got) != 0 {
		t.Fatalf("delivered an obsolete permission: %v", got)
	}
	cmd["command_id"] = uuid.NewString()
	code, body = e.do(nil, "", "POST", "/coordination/commands", j(cmd), commandBearer(session))
	e.must(409, code, body, "older answer cannot target replacement")
	current := read()
	if len(current) != 1 || current[0].Approval == nil || current[0].ID == items[0].ID || current[0].Approval.RequestID != "request-2" {
		t.Fatalf("missing replacement: %+v", current)
	}
	cmd["command_id"], cmd["request_id"], cmd["action"] = uuid.NewString(), current[0].Approval.RequestID, "deny"
	code, body = e.do(nil, "", "POST", "/coordination/commands", j(cmd), commandBearer(session))
	e.must(200, code, body, "deny the current request")
	if got := poll(); len(got) != 1 || got[0]["request_id"] != "request-2" || got[0]["action"] != "deny" || got[0]["command_id"] != cmd["command_id"] {
		t.Fatalf("expected only the new denial: %v", got)
	}
	status["state"] = "working"
	sync()
	if got := read(); len(got) != 0 {
		t.Fatalf("answered prompt still visible: %+v", got)
	}
}

func TestInboxSyncedProjectPrivacyAndExpiry(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member, outsider := e.person("member", team), e.person("member", team)
	repo := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repo, member, true)
	scope := store.CoordinationProjectScope(team, repo)
	ctx := context.Background()
	row := store.Presence{Session: "s", Resource: "agents/s", RepoID: repo,
		Status: json.RawMessage(`{"state":"waiting_for_you","machine":"Laptop","task":"private task","agent_id":"a","run_id":"r","session_id":"s","generation":"g","request_id":"req","action_digest":"private digest","approval":{"tool":"Bash","summary":"private command"},"results":{"tests":{"ok":false,"command":"private test"}}}`)}
	if err := e.st.ReplacePresence(ctx, scope, "runner", []store.Presence{row}); err != nil {
		t.Fatal(err)
	}
	read := func(user teammate, want int) []store.InboxItem {
		t.Helper()
		code, body := taskCall(e, user.key, "codex:reader", "GET", "/coordination/inbox?repo_id="+repo, nil)
		e.must(want, code, body, "read synced inbox")
		if want != 200 {
			return nil
		}
		var result struct{ Items []store.InboxItem }
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatal(err)
		}
		return result.Items
	}
	read(outsider, 403)
	for _, share := range []bool{true, false} {
		code, body := taskCall(e, owner.key, "codex:owner", "PUT", "/coordination/projects/"+repo, map[string]any{
			"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true, "share_intents": share,
		})
		e.must(200, code, body, "change sharing without another sync")
		items := read(member, 200)
		if share {
			if len(items) != 2 || items[0].Detail != "private command" || len(items[0].Remote) == 0 || items[1].Detail != "private test" {
				t.Fatalf("missing allowed details: %+v", items)
			}
		} else if len(items) != 1 || items[0].Kind != "question" || items[0].Machine != "Laptop" || items[0].Approval != nil || len(items[0].Remote) != 0 || strings.Contains(string(j(items)), "private") {
			t.Fatalf("expected only the waiting state after opt-out: %+v", items)
		}
	}
	if _, err := e.st.Pool.Exec(ctx, `UPDATE coordination_presence SET updated_at=NOW()-INTERVAL '1 hour' WHERE scope_key=$1 AND machine_id='runner'`, scope); err != nil {
		t.Fatal(err)
	}
	if items := read(member, 200); len(items) != 0 {
		t.Fatalf("expired presence still shown: %+v", items)
	}
}
