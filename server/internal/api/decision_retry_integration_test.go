// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestTaskDecisionRetriesAcrossProjects(t *testing.T) {
	e := setup(t)
	const route = "/coordination/working-memory"
	task := "tsk_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	write := func(key, id, text string) {
		t.Helper()
		code, b := taskCall(e, key, "codex:writer", "POST", route, map[string]any{"key": id, "lines": []any{map[string]any{"kind": "decision", "text": text}}})
		e.must(200, code, b, "append decision")
	}
	type result struct {
		code int
		body []byte
	}
	finish := func(key, id, project string) result {
		code, b := taskCall(e, key, "codex:finisher", "POST", route+"/finish", map[string]any{"key": id, "project_id": project})
		return result{code, b}
	}
	promoted := func(r result) int {
		t.Helper()
		e.must(200, r.code, r.body, "finish decision")
		var receipt struct{ Promoted *int }
		if err := json.Unmarshal(r.body, &receipt); err != nil || receipt.Promoted == nil {
			t.Fatalf("bad receipt: %s", r.body)
		}
		return *receipt.Promoted
	}
	key := e.personalKey(e.person(""))
	const text = "Use integer cents for parcel freight"
	write(key, task, text)
	if got := promoted(finish(key, task, "shop")); got != 1 {
		t.Fatalf("first promotion: %d", got)
	}
	for _, project := range []string{"another", ""} {
		if got := promoted(finish(key, task, project)); got != 0 {
			t.Errorf("retry in %q promoted %d", project, got)
		}
	}
	// A late decision remains eligible. Multiple finishers can race after the
	// working record lock is released, before either inserts its memory.
	write(key, task, "Round tax only once per invoice")
	start := make(chan struct{})
	results := make(chan result, 6)
	for i := range cap(results) {
		go func() { <-start; results <- finish(key, task, fmt.Sprintf("repo%d", i)) }()
	}
	close(start)
	total := 0
	for range cap(results) {
		total += promoted(<-results)
	}
	if total != 1 {
		t.Errorf("concurrent retries promoted %d, want one new decision", total)
	}
	var count, original int
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT count(*),count(*) FILTER (WHERE content=$2 AND project_id='shop') FROM memories WHERE metadata->>'key'=$1`, task, text).Scan(&count, &original); err != nil || count != 2 || original != 1 {
		t.Fatalf("rows=%d, original=%d, err=%v", count, original, err)
	}
	for _, tc := range []struct{ key, id string }{{key, "tsk_different"}, {e.personalKey(e.person("")), task}} {
		write(tc.key, tc.id, text)
		if got := promoted(finish(tc.key, tc.id, "separate")); got != 1 {
			t.Errorf("independent task or account suppressed: %d", got)
		}
	}
}
