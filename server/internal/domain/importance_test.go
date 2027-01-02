// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package domain

import "testing"

func TestImportanceSignals(t *testing.T) {
	for _, tc := range []struct {
		kind    MemoryType
		text    string
		replace bool
		want    int
		why     string
	}{
		{"profile", "Prefer pnpm", false, 3, "profile"},
		{"semantic", "New port", true, 3, "correction"},
		{"procedural", "Replaces 00000000-0000-4000-8000-000000000001: use pnpm", false, 3, "correction"},
		{"episodic", "We chose SQLite because commits are durable.", false, 3, "decision with reason"},
		{"episodic", "We chose SQLite.", false, 2, "decision"},
		{"episodic", "The build finished.", false, 1, "event"},
		{"semantic", "We use SQLite.", false, 2, "fact or procedure"},
		{"procedural", "Run tests.", false, 2, "fact or procedure"},
	} {
		m := Memory{MemoryType: tc.kind, Content: tc.text}
		if err := m.SetImportance(nil, tc.replace); err != nil || m.Importance != tc.want || m.ImportanceReason != tc.why {
			t.Errorf("%s: %d %s %v", tc.text, m.Importance, m.ImportanceReason, err)
		}
	}
	m := Memory{Source: ".memro/rules.md"}
	if err := m.SetImportance(nil, false); err != nil || m.Importance != 3 {
		t.Fatal(m, err)
	}
	for _, level := range []int{0, 1, 2, 3, 4} {
		err := m.SetImportance(&level, true)
		if level < 1 || level > 3 {
			if err == nil {
				t.Fatal("accepted", level)
			}
		} else if err != nil || m.Importance != level || m.ImportanceReason != "explicit" {
			t.Fatal(m, err)
		}
	}
}
