// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/memrohq/memro/server/internal/store"
)

func TestDuplicateReviewIsScopedConfirmedAndRestorable(t *testing.T) {
	e := setup(t)
	a, b := newAgent(t), newAgent(t)
	e.register(a)
	e.register(b)
	older := e.remember(a, "We release the checkout service on Wednesdays.", "semantic")
	foreign := e.remember(a, "Another project's checkout deployment schedule.", "semantic")
	newer := e.remember(a, "Wednesday is checkout release day.", "semantic")
	e.waitEmbedded(a, 3)
	// Pin similarity instead of relying on the test embedder's ranking.
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE memories SET project_id='another' WHERE id=$1`, foreign); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE memory_embeddings SET embedding=(SELECT embedding FROM memory_embeddings WHERE memory_id=$1 AND model='fake-64') WHERE agent_id=$2 AND model='fake-64'`, newer, a.id); err != nil {
		t.Fatal(err)
	}
	route := "/memory/duplicates/" + newer
	preview := func(who agent) []store.DuplicatePair {
		t.Helper()
		code, data := e.do(&who, "v2", "GET", route, nil, nil)
		e.must(200, code, data, "preview")
		var result struct {
			Pairs []store.DuplicatePair `json:"pairs"`
		}
		if err := json.Unmarshal(data, &result); err != nil {
			t.Fatal(err)
		}
		return result.Pairs
	}
	if got := preview(a); len(got) != 1 || got[0].Older.String() != older || got[0].Newer.String() != newer {
		t.Fatalf("pairs: %+v", got)
	}
	if len(preview(b)) != 0 {
		t.Fatal("other identity saw candidates")
	}
	merge := func(who agent, id string, confirm bool, status int) {
		t.Helper()
		code, data := e.do(&who, "v2", "POST", route, j(map[string]any{"older_id": id, "confirm": confirm}), nil)
		e.must(status, code, data, "confirm merge")
	}
	merge(a, older, false, 400)
	merge(b, older, true, 409)
	merge(a, foreign, true, 409)
	merge(a, older, true, 200)
	merge(a, older, true, 409)
	if len(preview(a)) != 0 {
		t.Fatal("archive still visible")
	}
	code, data := e.do(&a, "v2", "POST", "/memory/restore/"+older, nil, nil)
	e.must(200, code, data, "restore original")
}
