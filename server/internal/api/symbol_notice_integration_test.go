// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// #290: a contract change on one branch that another branch uses reaches both
// agents once, as one inbox message each; reposting doesn't repeat it, and a
// new change to the contract does.
func TestSymbolConflictNoticeOncePerChange(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("symbol-notice"))
	key := e.createKey(session)
	post := func(who, branch, changed, used string) {
		t.Helper()
		status := json.RawMessage(`{"v":1,"repo":"memro","state":"working","branch":"` + branch + `",
			"changed_files":[{"path":"api/session.ts"}],"changed_symbols":[` + changed + `],"used_symbols":[` + used + `]}`)
		code, body := e.do(nil, "", http.MethodPost, "/coordination/claim", j(map[string]any{
			"resource": "agents/" + who, "session_id": who, "intent": "working · memro", "status": status,
		}), bearer(key))
		e.must(http.StatusOK, code, body, "status for "+who)
	}
	inbox := func(who string) []string {
		t.Helper()
		code, body := e.do(nil, "", http.MethodGet, "/coordination/active", nil, bearer(key))
		e.must(http.StatusOK, code, body, "active")
		var active struct {
			Intents []struct {
				Resource string `json:"resource"`
				Intent   string `json:"intent"`
			} `json:"intents"`
		}
		_ = json.Unmarshal(body, &active)
		var out []string
		for _, i := range active.Intents {
			if i.Resource == "inbox/"+who && strings.Contains(i.Intent, "login") {
				out = append(out, i.Intent)
			}
		}
		return out
	}
	waitFor := func(who string, n int) []string {
		t.Helper()
		var got []string
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
			if got = inbox(who); len(got) >= n {
				return got
			}
		}
		t.Fatalf("%s inbox has %d notices, want %d", who, len(got), n)
		return nil
	}
	change := `{"name":"login","kind":"function","file":"auth/login.ts","contract_changed":true,"changes":["signature"]}`
	use := `{"name":"login","file":"auth/login.ts"}`
	post("codex:changer", "feat/auth", change, "")
	post("claude-code:user", "feat/session", "", use)
	got := waitFor("codex:changer", 1)
	if !strings.Contains(got[0], "claude-code:user") || !strings.Contains(got[0], "signature") || !strings.Contains(got[0], "auth/login.ts") {
		t.Fatalf("notice doesn't name the other agent, the change and the file: %q", got[0])
	}
	waitFor("claude-code:user", 1)

	// The same statuses again: no second notice.
	post("codex:changer", "feat/auth", change, "")
	post("claude-code:user", "feat/session", "", use)
	time.Sleep(500 * time.Millisecond)
	if n := len(inbox("codex:changer")); n != 1 {
		t.Fatalf("same change notified %d times, want once", n)
	}

	// A new change to the contract is announced again.
	post("codex:changer", "feat/auth", `{"name":"login","kind":"function","file":"auth/login.ts","contract_changed":true,"changes":["removed parameter"]}`, "")
	if got := waitFor("codex:changer", 2); !strings.Contains(strings.Join(got, "\n"), "removed parameter") {
		t.Fatalf("new change not announced: %q", got)
	}
}
