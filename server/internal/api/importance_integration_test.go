// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/memrohq/memro/server/internal/domain"
)

func TestImportancePersists(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	for _, tc := range []struct {
		kind, text string
		level      int
	}{
		{"episodic", "starling build completed", 1}, {"semantic", "starling uses SQLite", 2}, {"profile", "starling prefers pnpm", 3}, {"semantic", "starling chose Git because it works offline", 3}} {
		id := e.remember(a, tc.text, tc.kind)
		var level int
		var why string
		if err := e.st.Pool.QueryRow(t.Context(), "SELECT importance,importance_reason FROM memories WHERE id=$1", id).Scan(&level, &why); err != nil || level != tc.level || why == "" {
			t.Fatalf("%s: %d %q %v", tc.kind, level, why, err)
		}
	}
	for _, n := range []int{0, 1, 4} {
		code, b := e.do(&a, "v2", "POST", "/memory", j(map[string]any{"content": "starling override", "importance": n, "memory_type": "profile"}), nil)
		if n != 1 {
			e.must(400, code, b, "invalid importance")
			continue
		}
		e.must(200, code, b, "explicit override")
		var m domain.Memory
		if err := json.Unmarshal(b, &m); err != nil || m.Importance != 1 || m.ImportanceReason != "explicit" {
			t.Fatal(string(b))
		}
	}
}
