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
	}}), nil)
	e.must(204, code, b, "post events")
	code, b = e.do(&a, "v2", "POST", "/coordination/events", j(map[string]any{"events": []map[string]any{{"outcome": "exploded"}}}), nil)
	e.must(400, code, b, "unknown outcome")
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
