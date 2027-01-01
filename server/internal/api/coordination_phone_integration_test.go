// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func phoneHeaders(token string, team uuid.UUID) map[string]string {
	h := commandBearer(token)
	if team != uuid.Nil {
		h["X-Team-Id"] = team.String()
	}
	return h
}

func TestPhoneCoordinationScope(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	personal := e.personalKey(member)
	phone := phoneHeaders(member.session, team)
	for _, scope := range []struct{ key, name string }{{personal, "personal-card"}, {owner.key, "team-card"}} {
		h := commandBearer(scope.key)
		code, body := e.do(nil, "", "POST", "/coordination/claim", j(map[string]any{
			"resource": "agents/" + scope.name, "session_id": scope.name, "intent": scope.name,
			"status": map[string]any{
				"v": 1, "state": "waiting_for_you", "machine": "laptop",
				"request_id": scope.name, "action_digest": "sha256:abc",
				"approval": map[string]string{"tool": "Bash", "summary": scope.name},
			},
		}), h)
		e.must(200, code, body, "seed board")
	}
	for _, tc := range []struct {
		name     string
		h        map[string]string
		selected bool
	}{
		{"no selector", commandBearer(member.session), false},
		{"selected team", phone, true},
		{"team key", commandBearer(owner.key), true},
		{"matching team key", phoneHeaders(owner.key, team), true},
		{"personal key", commandBearer(personal), false},
		{"viewer", phoneHeaders(e.person("viewer", team).session, team), true},
	} {
		for _, route := range []string{"board", "active", "inbox"} {
			code, body := e.do(nil, "", "GET", "/coordination/"+route, nil, tc.h)
			e.must(200, code, body, tc.name)
			if bytes.Contains(body, []byte("team-card")) != tc.selected || bytes.Contains(body, []byte("personal-card")) == tc.selected {
				t.Errorf("%s %s returned the wrong claims: %s", tc.name, route, body)
			}
			if route == "board" {
				var board struct {
					Team json.RawMessage `json:"team_id"`
				}
				want := "null"
				if tc.selected {
					want = string(j(team))
				}
				if err := json.Unmarshal(body, &board); err != nil || string(board.Team) != want {
					t.Errorf("%s team_id = %q, want %q: %v", tc.name, string(board.Team), want, err)
				}
			}
		}
	}
	code, body := e.do(nil, "", "GET", "/coordination/board?team_id="+team.String(), nil, commandBearer(member.session))
	e.must(200, code, body, "session query selector")
	if !bytes.Contains(body, []byte("team-card")) {
		t.Error("team_id query did not select the team")
	}
	code, body = e.do(nil, "", "GET", "/coordination/board?team_id="+uuid.NewString(), nil, phone)
	e.must(200, code, body, "header takes precedence")
	if !bytes.Contains(body, []byte("team-card")) {
		t.Error("header did not select the team")
	}
}

func TestPhoneCoordinationActivityAndReplies(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	phone := phoneHeaders(owner.session, team)
	personal := commandBearer(owner.session)
	key := commandBearer(owner.key)
	key["X-Session-Id"] = "codex:sender"
	code, body := e.do(nil, "", "PUT", "/coordination/settings", j(map[string]bool{"share_activity": true}), phone)
	e.must(200, code, body, "enable team activity")
	code, body = e.do(nil, "", "GET", "/coordination/settings", nil, phone)
	e.must(200, code, body, "team settings")
	if !bytes.Contains(body, []byte(`"share_activity":true`)) {
		t.Errorf("wrong settings: %s", body)
	}
	const session = "codex:phone"
	const activity = "/coordination/activity"
	for _, h := range []map[string]string{key, phone} {
		code, body = e.do(nil, "", "POST", activity, j(map[string]any{"activity": []map[string]string{{"session": session, "kind": "step", "text": "team-step"}}}), h)
		if code != 204 {
			t.Errorf("team activity write: %d %s", code, body)
		}
	}
	for _, h := range []map[string]string{phone, personal} {
		code, body = e.do(nil, "", "GET", activity+"?session="+session, nil, h)
		e.must(200, code, body, "read agent activity")
		if bytes.Contains(body, []byte("team-step")) != (h["X-Team-Id"] != "") {
			t.Errorf("wrong activity scope: %s", body)
		}
	}
	var tracked uuid.UUID
	// A phone reply is a person's intent. A key posting to the same inbox
	// must remain an agent even if it asks to be treated as a person.
	for _, tc := range []struct {
		h       map[string]string
		message string
		human   bool
	}{
		{phone, "phone-reply", true}, {key, "agent-reply", false},
	} {
		code, body = e.do(nil, "", "POST", "/coordination/intent", j(map[string]any{
			"resource": "inbox/" + session, "intent": tc.message, "receipt_requested": !tc.human, "from_person": true,
		}), tc.h)
		e.must(200, code, body, "send reply")
		var reply struct {
			ID     uuid.UUID `json:"id"`
			Person bool      `json:"from_person"`
		}
		if err := json.Unmarshal(body, &reply); err != nil || reply.Person != tc.human {
			t.Errorf("reply attribution: %s %v", body, err)
		}
		if !tc.human {
			tracked = reply.ID
		}
	}
	for _, tc := range []struct {
		h    map[string]string
		want bool
	}{{key, true}, {phone, true}, {personal, false}} {
		code, body = e.do(nil, "", "GET", "/coordination/active?resource=inbox/"+session, nil, tc.h)
		e.must(200, code, body, "inbox")
		for _, message := range []string{"phone-reply", "agent-reply"} {
			if bytes.Contains(body, []byte(message)) != tc.want {
				t.Errorf("wrong inbox for %s: %s", message, body)
			}
		}
	}
	// Even a matching recipient session cannot acknowledge across scopes.
	for _, h := range []map[string]string{personal, phone} {
		h["X-Session-Id"] = session
		code, body = e.do(nil, "", "POST", "/coordination/message-receipts", j(map[string]any{"ids": []uuid.UUID{tracked}}), h)
		e.must(204, code, body, "record pickup")
		code, body = e.do(nil, "", "GET", "/coordination/active?resource=inbox/"+session, nil, key)
		e.must(200, code, body, "sender checks pickup")
		if bytes.Contains(body, []byte(`"received_at":"`)) != (h["X-Team-Id"] != "") {
			t.Errorf("wrong pickup scope: %s", body)
		}
	}
}

// Read only the headers for a refusal. A regression returning a live SSE
// response must not hang the test.
func phoneStream(t *testing.T, e *env, h map[string]string) *http.Response {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, "GET", e.srv.URL+"/coordination/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range h {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func TestPhoneCoordinationRefusals(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	outsider := e.person("")
	billing := e.person("")
	if err := e.st.AddMember(t.Context(), team, billing.user, "billing"); err != nil {
		t.Fatal(err)
	}
	removed := e.person("member", team)
	code, body := e.do(nil, "", "DELETE", "/tenant/"+team.String()+"/members/"+removed.user.String(), nil, commandBearer(owner.session))
	e.must(204, code, body, "remove member")
	bad := commandBearer(owner.session)
	bad["X-Team-Id"] = "not-a-uuid"
	for _, tc := range []struct {
		name string
		h    map[string]string
		want int
	}{
		{"non-member", phoneHeaders(outsider.session, team), 403},
		{"billing only", phoneHeaders(billing.session, team), 403},
		{"personal key selecting team", phoneHeaders(e.personalKey(owner), team), 403},
		{"team key switching team", phoneHeaders(owner.key, uuid.New()), 403},
		{"former member key", commandBearer(removed.key), 403},
		{"invalid team", bad, 400},
	} {
		for _, route := range []string{"board", "active", "inbox", "activity?session=s", "settings"} {
			code, body := e.do(nil, "", "GET", "/coordination/"+route, nil, tc.h)
			if code != tc.want {
				t.Errorf("%s %s: %d, want %d: %.90s", tc.name, route, code, tc.want, body)
			}
		}
		resp := phoneStream(t, e, tc.h)
		resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Errorf("%s stream: %d, want %d", tc.name, resp.StatusCode, tc.want)
		}
		for _, route := range []string{"intent", "commands", "message-receipts", "warning-receipts"} {
			code, body := e.do(nil, "", "POST", "/coordination/"+route, j(map[string]string{"resource": "inbox/test", "intent": "wrong-scope"}), tc.h)
			if code != tc.want {
				t.Errorf("%s %s: %d, want %d: %.90s", tc.name, route, code, tc.want, body)
			}
		}
	}
	viewer := phoneHeaders(e.person("viewer", team).session, team)
	code, body = e.do(nil, "", "POST", "/coordination/intent", j(map[string]string{"resource": "inbox/test", "intent": "blocked"}), viewer)
	e.must(403, code, body, "viewer cannot reply")
}

func TestPhoneCoordinationStream(t *testing.T) {
	e := setup(t)
	// Start LISTEN at boot as in production, before the first subscription.
	e.api.ListenForChanges()
	team, owner := e.newTeam()
	member := e.person("member", team)
	resp := phoneStream(t, e, phoneHeaders(member.session, team))
	if resp.StatusCode != 200 {
		t.Fatalf("stream: %d", resp.StatusCode)
	}
	scan := bufio.NewScanner(resp.Body)
	next := func() string {
		for scan.Scan() {
			if event, ok := strings.CutPrefix(scan.Text(), "event: "); ok {
				return event
			}
		}
		return ""
	}
	if next() != "ready" {
		t.Fatal("expected ready")
	}
	publish := func() {
		code, body := e.do(nil, "", "POST", "/coordination/intent", j(map[string]string{"resource": "inbox/test", "intent": "team-change"}), commandBearer(owner.key))
		e.must(200, code, body, "publish")
	}
	publish()
	if next() != "change" {
		t.Fatalf("missing selected team event: %v", scan.Err())
	}
	code, body := e.do(nil, "", "DELETE", "/tenant/"+team.String()+"/members/"+member.user.String(), nil, commandBearer(owner.session))
	e.must(204, code, body, "remove subscriber")
	publish()
	if got := next(); got != "" || scan.Err() != nil {
		t.Fatalf("stream did not close on removal: %q %v", got, scan.Err())
	}
}
