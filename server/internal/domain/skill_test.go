// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package domain

import "testing"

func TestMemoryIsSkillUsesExactTopLevelSource(t *testing.T) {
	for _, tc := range []struct {
		name     string
		metadata string
		want     bool
	}{
		{"source without payload", `{"source":"memro-skill"}`, true},
		{"other keys do not override source", `{"source":"memro-skill","Source":"other"}`, true},
		{"wrong key case", `{"Source":"memro-skill"}`, false},
		{"wrong value case", `{"source":"Memro-Skill"}`, false},
		{"nested only", `{"skill":{"source":"memro-skill"}}`, false},
		{"wrong type", `{"source":["memro-skill"]}`, false},
		{"malformed", `{"source":"memro-skill"`, false},
		{"absent", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := Memory{Metadata: []byte(tc.metadata)}
			if got := m.IsSkill(); got != tc.want {
				t.Fatalf("IsSkill() = %v, want %v", got, tc.want)
			}
		})
	}
}
