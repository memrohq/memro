// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/api"
	"github.com/memrohq/memro/server/internal/store"
)

// signed builds a v2-signed request, for calls e.do can't make (a stream left open).
func signed(e *env, a agent, method, path string, body []byte) *http.Request {
	req, _ := http.NewRequest(method, e.srv.URL+path, bytes.NewReader(body))
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	req.Header.Set("X-Signature-Version", "2")
	req.Header.Set("X-Agent-Id", a.id)
	req.Header.Set("X-Timestamp", ts)
	req.Header.Set("X-Signature", hex.EncodeToString(ed25519.Sign(a.priv, []byte(ts+"\n"+method+"\n"+req.URL.RequestURI()+"\n"+string(body)))))
	return req
}

func TestCoordinationEventsRecordAndList(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	code, b := e.do(&a, "v2", "POST", "/coordination/events", j(map[string]any{"events": []map[string]any{
		{"session": "claude-code:aa", "tool": "claude-code", "outcome": "deny", "resource": "shop/./cart.js", "holder": "codex:bb"},
		{"session": "claude-code:aa", "tool": "claude-code", "outcome": "git-deny", "detail": "git stash"},
		{"session": "claude-code:aa", "tool": "claude-code", "outcome": "future-client-event", "detail": "must be skipped"},
	}}), nil)
	e.must(200, code, b, "post events")
	var postResult struct {
		SkippedEvents int `json:"skipped_events"`
	}
	if err := json.Unmarshal(b, &postResult); err != nil || postResult.SkippedEvents != 1 {
		t.Fatalf("post result = %s, err=%v; want one skipped event", b, err)
	}
	code, b = e.do(&a, "v2", "POST", "/coordination/events", j(map[string]any{"events": []map[string]any{}}), nil)
	e.must(400, code, b, "no events")

	code, b = e.do(&a, "v2", "GET", "/coordination/events", nil, nil)
	e.must(200, code, b, "list events")
	var res struct{ Events []store.CoordinationEvent }
	_ = json.Unmarshal(b, &res)
	if len(res.Events) != 2 || res.Events[0].Outcome != "git-deny" || res.Events[1].Resource != "shop/cart.js" || res.Events[1].Holder != "codex:bb" {
		t.Fatalf("events = %+v", res.Events)
	}
	other := newAgent(t)
	_ = e.st.CreateIdentity(context.Background(), other.id, nil, uuid.Nil)
	code, b = e.do(&other, "v2", "GET", "/coordination/events", nil, nil)
	e.must(200, code, b, "another account's list")
	if strings.Contains(string(b), "shop/cart.js") {
		t.Fatal("another account must not see these events")
	}
}

func TestCoordinationConflictNoticeIsPairAndFileRateLimited(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	post := func(session, other, resource string) bool {
		code, b := e.do(&a, "v2", "POST", "/coordination/conflict-notice", j(map[string]any{
			"session_id": session, "other_session": other, "resource": resource, "tool": "codex",
			"message": "codex:one on host, branch feature/x, is also changing repo/a.go. Coordinate: one of you should rebase on the other, or split the work.",
		}), nil)
		e.must(200, code, b, "conflict notice")
		var res struct {
			Notified bool `json:"notified"`
		}
		if err := json.Unmarshal(b, &res); err != nil {
			t.Fatal(err)
		}
		return res.Notified
	}
	if !post("codex:one", "claude:two", "repo/a.go") {
		t.Fatal("first pair notice should send")
	}
	if post("claude:two", "codex:one", "repo/a.go") {
		t.Fatal("reverse race should be deduplicated")
	}
	if !post("codex:one", "claude:two", "repo/b.go") {
		t.Fatal("a different file should have its own notice")
	}
	code, b := e.do(&a, "v2", "GET", "/coordination/active", nil, nil)
	e.must(200, code, b, "active inbox")
	var active activeResponse
	if err := json.Unmarshal(b, &active); err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, in := range active.Intents {
		if in.Resource == "inbox/claude:two" {
			count++
		}
	}
	if count != 2 {
		t.Fatalf("inbox entries = %d, want one per file", count)
	}
	code, b = e.do(&a, "v2", "GET", "/coordination/events", nil, nil)
	e.must(200, code, b, "conflict events")
	var events struct {
		Events []store.CoordinationEvent `json:"events"`
	}
	if err := json.Unmarshal(b, &events); err != nil {
		t.Fatal(err)
	}
	count = 0
	for _, event := range events.Events {
		if event.Outcome == "conflict-pair-notified" {
			count++
		}
	}
	if count != 2 {
		t.Fatalf("conflict events = %d, want 2", count)
	}
}

func TestOfflineSyncOverlapNotifiesBothSessions(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	syncMachine := func(machine, session, resource string, reconnected bool) (int, []byte) {
		return e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
			"machine_id":  machine,
			"changed":     true,
			"reconnected": reconnected,
			"leases": []map[string]any{{
				"session": session, "resource": resource, "repo_id": "stable-shop-id", "sync_mode": "fast", "intent": "editing cart",
			}},
		}), nil)
	}
	code, body := e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "machine-a", "changed": true,
		"leases":  []map[string]any{{"session": "session-a", "resource": "shop/cart.js", "repo_id": "stable-shop-id", "sync_mode": "fast", "intent": "editing cart"}},
		"history": []map[string]any{{"resource": "agents/finished-session", "session": "finished-session", "since": time.Now().UTC().Add(-time.Minute), "intent": "finished · task done", "status": map[string]any{"v": 1, "state": "finished", "state_since": time.Now().UTC().Add(-time.Minute)}}},
		"events":  []map[string]any{{"session": "session-a", "outcome": "future-client-event", "detail": "must be skipped"}},
	}), nil)
	e.must(200, code, body, "first machine sync")
	var firstSync struct {
		SkippedEvents int `json:"skipped_events"`
	}
	if err := json.Unmarshal(body, &firstSync); err != nil || firstSync.SkippedEvents != 1 {
		t.Fatalf("first sync = %s, err=%v; unknown event must not block presence", body, err)
	}
	code, body = e.do(&a, "v2", "GET", "/coordination/active", nil, nil)
	e.must(200, code, body, "active after sync with unknown event")
	var activeAfterFirst map[string]any
	if err := json.Unmarshal(body, &activeAfterFirst); err != nil {
		t.Fatal(err)
	}
	claims, _ := activeAfterFirst["claims"].([]any)
	foundMachine := false
	for _, raw := range claims {
		claim, _ := raw.(map[string]any)
		if claim["machine"] == "machine-a" && claim["resource"] == "shop/cart.js" {
			foundMachine = true
		}
	}
	if !foundMachine {
		t.Fatalf("sync with an unknown event did not apply leases: %s", body)
	}
	code, body = e.do(&a, "v2", "GET", "/coordination/board", nil, nil)
	e.must(200, code, body, "board after sync with unknown event")
	var board struct {
		Leases []store.Lease `json:"leases"`
	}
	if err := json.Unmarshal(body, &board); err != nil {
		t.Fatal(err)
	}
	foundHistory := false
	for _, lease := range board.Leases {
		if lease.HolderSession == "finished-session" && lease.ReleasedAt != nil {
			foundHistory = true
		}
	}
	if !foundHistory {
		t.Fatalf("sync with an unknown event did not apply history: %s", body)
	}
	// Establish a recent heartbeat for B, then tell the server it went offline
	// before reconnecting with an overlapping local claim.
	code, body = e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{"machine_id": "machine-b", "leases": []any{}}), nil)
	e.must(200, code, body, "second machine initial heartbeat")
	code, body = syncMachine("machine-b", "session-b", "shop/cart.js", true)
	e.must(200, code, body, "reconnecting machine sync")
	var syncResult struct {
		Presence      []store.Presence `json:"presence"`
		SkippedEvents int              `json:"skipped_events"`
	}
	if err := json.Unmarshal(body, &syncResult); err != nil {
		t.Fatal(err)
	}
	if len(syncResult.Presence) == 0 || syncResult.Presence[0].RepoID != "stable-shop-id" || syncResult.Presence[0].SyncMode != "fast" {
		t.Fatalf("sync presence lost repository metadata: %+v", syncResult.Presence)
	}
	code, body = e.do(&a, "v2", "GET", "/coordination/active", nil, nil)
	e.must(200, code, body, "active board after reconnect")
	var active activeResponse
	if err := json.Unmarshal(body, &active); err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, intent := range active.Intents {
		if strings.HasPrefix(intent.Resource, "inbox/session-") && strings.Contains(intent.Intent, "Offline coordination conflict") {
			found[intent.Resource] = true
		}
	}
	if !found["inbox/session-a"] || !found["inbox/session-b"] {
		t.Fatalf("both sessions should receive offline conflict notices, found %v in %+v", found, active.Intents)
	}
}

// A watcher's stream says "change" within a second of a claim made by another session.
func TestCoordinationStreamSignalsChanges(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req := signed(e, a, "GET", "/coordination/stream", nil).WithContext(ctx)
	req.Header.Set("X-Session-Id", "desktop")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("stream: %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	events := make(chan string, 8)
	go func() {
		sc := bufio.NewScanner(resp.Body)
		for sc.Scan() {
			if ev, ok := strings.CutPrefix(sc.Text(), "event: "); ok {
				events <- ev
			}
		}
		close(events)
	}()
	if ev := <-events; ev != "ready" {
		t.Fatalf("first event = %q, want ready", ev)
	}
	time.Sleep(200 * time.Millisecond) // let the listener start
	start := time.Now()
	code, b := e.do(&a, "v2", "POST", "/coordination/claim", j(map[string]any{"resource": "repo/a.go", "intent": "edit", "session_id": "claude-code:aa"}), nil)
	e.must(200, code, b, "claim")
	select {
	case ev := <-events:
		if ev != "change" {
			t.Fatalf("event = %q, want change", ev)
		}
		if d := time.Since(start); d > time.Second {
			t.Fatalf("change arrived after %v, want under 1s", d)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no change event within 3s of a claim")
	}
}

func TestClaimPushWaitOncePerWindow(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	scope := "agent:push-wait-" + uuid.NewString()
	for i, want := range []bool{true, false, false} {
		ok, err := e.st.ClaimPushWait(ctx, scope, "codex:bb", 10*time.Minute)
		if err != nil || ok != want {
			t.Fatalf("claim %d = %v, %v; want %v", i, ok, err, want)
		}
	}
	if ok, _ := e.st.ClaimPushWait(ctx, scope, "other", 10*time.Minute); !ok {
		t.Fatal("another agent has its own window")
	}
	if ok, _ := e.st.ClaimPushWait(ctx, scope, "codex:bb", 0); !ok {
		t.Fatal("once the window has passed, the agent may push again")
	}
}

func TestClaimPushNoticeDeduplicatesLifecycleTransitions(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	scope := "agent:push-notice-" + uuid.NewString()
	for _, tc := range []struct {
		state, key string
		want       bool
	}{
		{"waiting_for_you", "2026-12-07T10:00:00Z", true},
		{"waiting_for_you", "2026-12-07T10:00:00Z", false},
		{"finished", "2026-12-07T11:00:00Z", true},
	} {
		ok, err := e.st.ClaimPushNotice(ctx, scope, "codex:s", tc.state, tc.key)
		if err != nil || ok != tc.want {
			t.Fatalf("ClaimPushNotice(%s,%s)=%v, %v; want %v", tc.state, tc.key, ok, err, tc.want)
		}
	}
}

// A burst of valid requests from one address, far over its limit, all pass:
// only failed credentials count against an address. Seen on staging, where
// 1,000 agents on one machine got 429s before any request was checked.
func TestValidBurstSkipsAddressLimit(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.Config.RateLimitMax = 5 })
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	codes := make(chan int, 60)
	var wg sync.WaitGroup
	for i := range 60 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := signed(e, a, "POST", "/coordination/claim", j(map[string]any{"resource": fmt.Sprintf("burst/%d.go", i), "intent": "edit", "session_id": fmt.Sprintf("s%d", i)}))
			req.Header.Set("Content-Type", "application/json")
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Error(err)
				return
			}
			res.Body.Close()
			codes <- res.StatusCode
		}()
	}
	wg.Wait()
	close(codes)
	for c := range codes {
		if c != 200 {
			t.Fatalf("a valid request in the burst got %d, want 200", c)
		}
	}
	// Bad credentials still use up the address: 401 until the limit, then 429.
	var bad []int
	for range 7 {
		code, _ := e.do(nil, "", "GET", "/auth/whoami", nil, map[string]string{"Authorization": "Bearer memro_sk_wrong"})
		bad = append(bad, code)
	}
	if bad[0] != 401 || bad[len(bad)-1] != 429 {
		t.Fatalf("bad credentials got %v, want 401s then 429", bad)
	}
	// A credential header doesn't skip the limit on public routes.
	code, _ := e.do(nil, "", "POST", "/auth/login", j(map[string]any{"email": "x@example.com"}), map[string]string{"Authorization": "Bearer anything"})
	if code != 429 {
		t.Fatalf("public route with a credential header after the limit = %d, want 429", code)
	}
}

// Two machines' local coordinators sync; each sees the other's files, the
// board shows both, and a cloud claim on a held file is granted with a warning.
func TestCoordinationSyncAcrossMachines(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	sync := func(machine string, leases []map[string]any) map[string][]map[string]any {
		code, b := e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{"machine_id": machine, "changed": true, "leases": leases,
			"events": []map[string]any{{"session": "s", "outcome": "waited", "resource": "r/x.js"}}}), nil)
		e.must(200, code, b, "sync "+machine)
		var out map[string][]map[string]any
		_ = json.Unmarshal(b, &out)
		return out
	}
	sync("m1", []map[string]any{
		{"resource": "repo/a.js", "session": "claude-code:aa", "intent": "fix [/w@mac]"},
		{"resource": "agents/claude-code:aa", "session": "claude-code:aa", "intent": "working · repo — fix"},
	})
	got := sync("m2", []map[string]any{{"resource": "repo/b.js", "session": "codex:bb", "intent": "refactor [/w@linux]"}})
	if len(got["presence"]) != 2 || got["presence"][0]["machine"] != "m1" {
		t.Fatalf("m2 should see m1's two claims, got %+v", got["presence"])
	}
	if got := sync("m1", []map[string]any{{"resource": "repo/a.js", "session": "claude-code:aa", "intent": "fix [/w@mac]"}}); len(got["presence"]) != 1 || got["presence"][0]["resource"] != "repo/b.js" {
		t.Fatalf("m1 should see only m2's file, got %+v", got["presence"])
	}

	code, b := e.do(&a, "v2", "GET", "/coordination/active", nil, nil)
	e.must(200, code, b, "board")
	if !strings.Contains(string(b), `"machine":"m1"`) || !strings.Contains(string(b), `"machine":"m2"`) {
		t.Fatalf("the board should list both machines: %s", b)
	}
	code, b = e.do(&a, "v2", "POST", "/coordination/claim", j(map[string]any{"resource": "repo/a.js", "intent": "edit", "session_id": "cursor:cc"}), nil)
	e.must(200, code, b, "cloud claim on a file m1 holds")
	var claim claimResponse
	var raw map[string]any
	_ = json.Unmarshal(b, &claim)
	_ = json.Unmarshal(b, &raw)
	if !claim.Granted || raw["elsewhere"] == nil {
		t.Fatalf("other machines are advisory: want granted with elsewhere, got %s", b)
	}

	sync("m1", nil) // m1 lets go of everything
	code, b = e.do(&a, "v2", "GET", "/coordination/active", nil, nil)
	e.must(200, code, b, "board after m1 emptied")
	if strings.Contains(string(b), `"machine":"m1"`) {
		t.Fatalf("m1 holds nothing now: %s", b)
	}
	code, b = e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{"leases": []any{}}), nil)
	e.must(400, code, b, "sync without machine_id")
}

func TestCoordinationResourceCanonicalizationAcrossEntryPoints(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	repoID := store.NormalizeRepoID("https://github.com/memrohq/memro.git")
	code, body := e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "machine-a",
		"leases": []map[string]any{
			{"resource": "memro/cli/a.js", "repo_id": repoID, "session": "local-a", "intent": "edit"},
			{"resource": "memro/cli/a/b.js", "repo_id": repoID, "session": "local-nested", "intent": "edit"},
			{"resource": `memro\\cli\\b.js`, "repo_id": repoID, "session": "local-b", "intent": "edit"},
			{"resource": "memro/cli/legacy.js", "repo_id": repoID, "session": "local-c", "intent": "edit"},
		},
	}), nil)
	e.must(200, code, body, "sync canonical paths")
	// Simulate a row written by the old path normalizer; readers still need to
	// canonicalize it while the next full sync replaces it.
	if _, err := e.st.Pool.Exec(context.Background(), `UPDATE coordination_presence SET resource=$1 WHERE scope_key=$2 AND machine_id=$3 AND session=$4`,
		"memrohq/memro/cli/legacy.js", store.CoordinationScopeKey(uuid.Nil, nil, a.id), "machine-a", "local-c"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ path, session string }{
		{"memrohq/memro/cli/a.js", "cloud-a"},
		{"memro/cli/a/b.js", "cloud-nested"},
		{"memro/cli/b.js", "cloud-b"},
		{"memrohq/memro/cli/legacy.js", "cloud-c"},
	} {
		code, body = e.do(&a, "v2", "POST", "/coordination/claim", j(map[string]any{
			"resource": tc.path, "repo_id": repoID, "session_id": tc.session, "intent": "edit",
		}), nil)
		e.must(200, code, body, "claim normalized path "+tc.path)
		var result struct {
			Granted   bool             `json:"granted"`
			Elsewhere []store.Presence `json:"elsewhere"`
		}
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatal(err)
		}
		if !result.Granted || len(result.Elsewhere) == 0 || result.Elsewhere[0].Machine != "machine-a" {
			t.Fatalf("claim %q should be granted with machine-a conflict, got %s", tc.path, body)
		}
	}
	var canonical string
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT resource FROM coordination_leases
		WHERE scope_key=$1 AND holder_session='cloud-nested' AND released_at IS NULL`, store.CoordinationScopeKey(uuid.Nil, nil, a.id)).Scan(&canonical); err != nil {
		t.Fatal(err)
	}
	if canonical != "memro/cli/a/b.js" {
		t.Fatalf("hook claim path = %q, want canonical repo/path", canonical)
	}
}

func TestCoordinationBoardShowsSymbolConflictsAcrossSessions(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	code, body := e.do(&a, "v2", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": "machine-symbols",
		"leases": []map[string]any{
			{
				"resource": "agents/contract-writer", "session": "contract-writer", "repo_id": "repo-hash",
				"status": map[string]any{
					"state": "working", "repo": "memro", "branch": "contract-change",
					"changed_files":   []map[string]any{{"path": "api/login.ts"}},
					"changed_symbols": []map[string]any{{"name": "login", "file": "api/login.ts", "contract_changed": true}},
				},
			},
			{
				"resource": "agents/new-caller", "session": "new-caller", "repo_id": "repo-hash",
				"status": map[string]any{
					"state": "working", "repo": "memro", "branch": "new-caller",
					"changed_files": []map[string]any{{"path": "api/client.ts"}},
					"used_symbols":  []map[string]any{{"name": "login", "file": "api/login.ts", "new_use": true, "used_in": "api/client.ts"}},
				},
			},
		},
	}), nil)
	e.must(200, code, body, "sync symbol status")
	code, body = e.do(&a, "v2", "GET", "/coordination/board", nil, nil)
	e.must(200, code, body, "board symbol conflicts")
	var board struct {
		SymbolConflicts []store.SymbolConflict `json:"symbol_conflicts"`
	}
	if err := json.Unmarshal(body, &board); err != nil {
		t.Fatal(err)
	}
	if len(board.SymbolConflicts) != 1 || board.SymbolConflicts[0].Symbol != "login" ||
		board.SymbolConflicts[0].ChangedBy != "contract-writer" || board.SymbolConflicts[0].UsedBy != "new-caller" {
		t.Fatalf("board should expose the contract/caller conflict across sessions: %+v; body=%s", board.SymbolConflicts, body)
	}
}

func TestActivityIsSharedOnlyWhenTurnedOn(t *testing.T) {
	e := setup(t)
	a, other := newAgent(t), newAgent(t)
	for _, x := range []agent{a, other} {
		if err := e.st.CreateIdentity(context.Background(), x.id, nil, uuid.Nil); err != nil {
			t.Fatal(err)
		}
	}
	reply := strings.Repeat("🔧", 3000) + "\n\n| Test | Result |\n| --- | --- |\n| API | **pass** |\n\nNext steps."
	longReply := strings.Repeat("🔧", 20001)
	line := j(map[string]any{"activity": []map[string]any{
		{"session": "claude-code:aa", "kind": "prompt", "text": strings.Repeat("p", 2100)},
		{"session": "claude-code:aa", "kind": "step", "text": "Bash npm test"},
		{"session": "claude-code:aa", "kind": "message", "text": reply},
		{"session": "claude-code:aa", "kind": "message", "text": longReply},
		{"session": "claude-code:aa", "kind": "message", "text": "API_KEY=exampleSecret123"},
	}})
	code, b := e.do(&a, "v2", "GET", "/coordination/settings", nil, nil)
	e.must(200, code, b, "settings")
	if !strings.Contains(string(b), `"share_activity":false`) {
		t.Fatalf("sharing must be off by default: %s", b)
	}
	code, b = e.do(&a, "v2", "POST", "/coordination/activity", line, nil)
	e.must(403, code, b, "activity while sharing is off")

	code, b = e.do(&a, "v2", "PUT", "/coordination/settings", j(map[string]any{"share_activity": true}), nil)
	e.must(200, code, b, "turn sharing on")
	code, b = e.do(&a, "v2", "POST", "/coordination/activity", line, nil)
	e.must(204, code, b, "activity while sharing is on")
	code, b = e.do(&a, "v2", "POST", "/coordination/activity", j(map[string]any{"activity": []map[string]any{{"kind": "transcript", "text": "x"}}}), nil)
	e.must(400, code, b, "unknown kind")

	list := func(who *agent) []store.Activity {
		code, b := e.do(who, "v2", "GET", "/coordination/activity?session=claude-code:aa", nil, nil)
		e.must(200, code, b, "list activity")
		var res struct{ Activity []store.Activity }
		_ = json.Unmarshal(b, &res)
		return res.Activity
	}
	got := list(&a)
	if len(got) != 5 || got[0].Kind != "prompt" || len(got[0].Text) != 2000 || got[1].Text != "Bash npm test" {
		t.Fatal("unexpected activity count or prompt/step")
	}
	if got[2].Kind != "message" || got[2].Text != reply {
		t.Errorf("Markdown reply changed in storage or retrieval: got %d bytes, want %d", len(got[2].Text), len(reply))
	}
	const marker = "…truncated"
	if got[3].Text != strings.Repeat("🔧", 20000-utf8.RuneCountInString(marker))+marker {
		t.Error("oversize reply must end with a visible marker inside the Unicode limit")
	}
	if got[4].Text != "API_KEY=[REDACTED]" {
		t.Error("reply secret was not redacted")
	}
	if len(list(&other)) != 0 {
		t.Fatal("another account must not see this activity")
	}

	// Turning sharing off deletes what was shared, and refuses more.
	code, b = e.do(&a, "v2", "PUT", "/coordination/settings", j(map[string]any{"share_activity": false}), nil)
	e.must(200, code, b, "turn sharing off")
	if len(list(&a)) != 0 {
		t.Fatal("activity must be deleted when sharing is turned off")
	}
	code, b = e.do(&a, "v2", "POST", "/coordination/activity", line, nil)
	e.must(403, code, b, "activity after sharing is off")
}

func TestWatchOnlyTeamViewerCannotChangeActivitySettings(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	viewer := e.person("viewer", team)

	code, body := humanTaskCall(e, viewer.session, team, "PUT", "/coordination/settings", map[string]any{"share_activity": true})
	e.must(403, code, body, "watch-only viewer cannot change activity settings")

	code, body = humanTaskCall(e, owner.session, team, "GET", "/coordination/settings", nil)
	e.must(200, code, body, "read activity settings after rejected update")
	if !strings.Contains(string(body), `"share_activity":false`) {
		t.Fatalf("rejected update changed the team setting: %s", body)
	}
}

// Only a message a signed-in person sent may answer a memro run agent's prompt
// (memrod checks from_person), so an agent's key can't approve another agent.
func TestMessagesSayWhetherAPersonSentThem(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("from-person"))
	key := e.createKey(session)
	send := func(auth map[string]string, text string) {
		code, b := e.do(nil, "", "POST", "/coordination/intent", j(map[string]any{"resource": "inbox/claude-code:aa", "intent": text, "session_id": "user"}), auth)
		e.must(200, code, b, "send "+text)
	}
	send(bearer(session), "yes from the phone")
	send(bearer(key), "yes from an agent's key")
	fromPerson := map[string]bool{}
	code, b := e.do(nil, "", "GET", "/coordination/active", nil, bearer(session))
	e.must(200, code, b, "board")
	var res struct {
		Intents []struct {
			Intent     string `json:"intent"`
			FromPerson bool   `json:"from_person"`
		}
	}
	_ = json.Unmarshal(b, &res)
	for _, it := range res.Intents {
		fromPerson[it.Intent] = it.FromPerson
	}
	if !fromPerson["yes from the phone"] || fromPerson["yes from an agent's key"] || len(fromPerson) != 2 {
		t.Fatalf("from_person = %v", fromPerson)
	}
	// The local coordinator gets the inbox through sync; it must carry the flag too.
	code, b = e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{"machine_id": "m1", "changed": true, "leases": []any{}}), bearer(key))
	e.must(200, code, b, "sync")
	if !strings.Contains(string(b), `"from_person":true`) || !strings.Contains(string(b), `"from_person":false`) {
		t.Fatalf("sync inbox lacks from_person: %s", b)
	}
}

// An agent that edits a held file in another checkout leaves an intent; the
// holder's next claim is told about it, the editor's own claims and inbox
// messages are not.
func TestCoordinationIntentOnAHeldFileReachesTheHolder(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), a.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	claim := func(session string) map[string]any {
		code, b := e.do(&a, "v2", "POST", "/coordination/claim", j(map[string]any{"resource": "repo/a.js", "intent": "edit [/mac@m]", "session_id": session}), nil)
		e.must(200, code, b, "claim as "+session)
		var out map[string]any
		_ = json.Unmarshal(b, &out)
		return out
	}
	if got := claim("claude-code:mac"); got["granted"] != true || got["elsewhere"] != nil {
		t.Fatalf("first claim: %v", got)
	}
	code, b := e.do(&a, "v2", "POST", "/coordination/intent", j(map[string]any{"resource": "repo/a.js", "intent": "Codex editing a.js [/win@pc]", "session_id": "codex:win"}), nil)
	e.must(200, code, b, "intent from the other checkout")
	code, b = e.do(&a, "v2", "POST", "/coordination/intent", j(map[string]any{"resource": "inbox/claude-code:mac", "intent": "hi", "session_id": "codex:win"}), nil)
	e.must(200, code, b, "a message")
	got := claim("claude-code:mac")
	others, _ := got["elsewhere"].([]any)
	if got["granted"] != true || len(others) != 1 {
		t.Fatalf("the holder should hear of codex:win only: %v", got)
	}
	if o := others[0].(map[string]any); o["session"] != "codex:win" || o["resource"] != "repo/a.js" || !strings.Contains(o["intent"].(string), "/win@pc") {
		t.Fatalf("elsewhere = %v", o)
	}
}
