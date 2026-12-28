// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// ADR 0056: a task's working memory is added to by agents, read back by the
// next session, bounded, redacted, private to the account, and ends after the task.
func TestWorkingMemory(t *testing.T) {
	e := setup(t)
	owner := e.person("")
	key := e.personalKey(owner)
	other := e.personalKey(e.person(""))
	call := func(k, method, path string, body any) (int, []byte) {
		return taskCall(e, k, "codex:worker", method, path, body)
	}
	type view struct {
		Repo  string
		Lines []struct{ Kind, Text, Session string }
	}
	read := func(k, wmKey string) view {
		code, b := call(k, "GET", "/coordination/working-memory?key="+wmKey, nil)
		e.must(200, code, b, "read")
		var v view
		_ = json.Unmarshal(b, &v)
		return v
	}

	code, b := call(key, "POST", "/coordination/working-memory", map[string]any{"key": "../etc", "lines": []any{map[string]any{"kind": "goal", "text": "x"}}})
	e.must(400, code, b, "a key is a task ID or repo@branch")
	code, b = call(key, "POST", "/coordination/working-memory", map[string]any{"key": "shop@feat/coupons", "lines": []any{map[string]any{"kind": "mood", "text": "x"}}})
	e.must(400, code, b, "unknown kind")
	code, b = call(key, "POST", "/coordination/working-memory", map[string]any{"key": "shop@feat/coupons", "repo": "shop", "lines": []any{
		map[string]any{"kind": "goal", "text": "Round discounted totals down to a whole cent"},
		map[string]any{"kind": "decision", "text": "Use integer cents; api_key=sk-abcdefghijklmnopqrstuvwxyz123456 stays out"},
	}})
	e.must(200, code, b, "add")
	for i := range 45 {
		code, b = call(key, "POST", "/coordination/working-memory", map[string]any{"key": "shop@feat/coupons", "lines": []any{map[string]any{"kind": "step", "text": fmt.Sprintf("step %d", i)}}})
		e.must(200, code, b, "add step")
	}
	v := read(key, "shop@feat/coupons")
	if len(v.Lines) != 40 || v.Lines[0].Kind != "goal" || v.Lines[1].Kind != "decision" || v.Lines[39].Text != "step 44" || v.Repo != "shop" {
		t.Fatalf("bounded record keeps the goal and decision, newest steps: %d lines, first %+v, last %+v", len(v.Lines), v.Lines[0], v.Lines[len(v.Lines)-1])
	}
	if strings.Contains(v.Lines[1].Text, "sk-abcdef") || v.Lines[0].Session != "codex:worker" {
		t.Fatalf("redacted and attributed: %+v", v.Lines[:2])
	}
	if got := read(other, "shop@feat/coupons"); len(got.Lines) != 0 {
		t.Fatalf("another account read it: %+v", got)
	}
	code, b = call(key, "POST", "/coordination/working-memory/finish", map[string]any{"key": "shop@feat/coupons", "project_id": "github.com/acme/shop"})
	e.must(200, code, b, "finish")
	if !strings.Contains(string(b), `"finished_at":"`) || !strings.Contains(string(b), `"promoted":1`) {
		t.Fatalf("finish promotes the one decision: %s", b)
	}
	var content, project, source string
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT content, project_id, metadata->>'source' FROM memories WHERE metadata->>'key' = 'shop@feat/coupons'`).Scan(&content, &project, &source); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(content, "Use integer cents") || project != "github.com/acme/shop" || source != "working_memory" {
		t.Fatalf("promoted memory: %q %q %q", content, project, source)
	}
	code, b = call(key, "POST", "/coordination/working-memory/finish", map[string]any{"key": "shop@feat/coupons", "project_id": "github.com/acme/shop"})
	e.must(200, code, b, "finish again")
	if !strings.Contains(string(b), `"promoted":0`) {
		t.Fatalf("a second finish promotes nothing: %s", b)
	}
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE working_memory SET expires_at = NOW() - INTERVAL '1 second'`); err != nil {
		t.Fatal(err)
	}
	if got := read(key, "shop@feat/coupons"); len(got.Lines) != 0 {
		t.Fatalf("expired record still read: %+v", got)
	}
	if n, err := e.st.DeleteExpiredWorkingMemory(t.Context()); err != nil || n < 1 {
		t.Fatalf("prune = %d, %v", n, err)
	}

	// Codex on #508: turns that end at once must all land, even on a new record.
	done := make(chan struct{}, 20)
	for i := range 20 {
		go func() {
			call(key, "POST", "/coordination/working-memory", map[string]any{"key": "shop@race", "lines": []any{map[string]any{"kind": "step", "text": fmt.Sprintf("turn %d", i)}}})
			done <- struct{}{}
		}()
	}
	for range 20 {
		<-done
	}
	if got := read(key, "shop@race"); len(got.Lines) != 20 {
		t.Fatalf("concurrent turns: %d of 20 lines kept", len(got.Lines))
	}
}
