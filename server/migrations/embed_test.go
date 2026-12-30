// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package migrations

import (
	"io/fs"
	"strings"
	"testing"
)

// The runner records only the number, so a number once released must never
// name a different migration: databases that applied it would skip the new one.
var retired = map[string]string{
	"0049": "0049_coordination_conflict_notices.sql",
	"0050": "0050_coordination_repo_identity.sql",
	"0051": "0051_coordination_machine_syncs.sql",
	// 0053-0056 were squashed into one 0053 before reaching production; staging
	// had applied them all. 0053 now names the squashed file.
	"0053": "0053_projects_teams_claim_modes.sql",
	"0054": "0054_team_spaces.sql",
	"0055": "0055_claim_modes.sql",
	"0056": "0056_device_code_team.sql",
}

func TestMigrationNumbersAreUniqueAndNotReused(t *testing.T) {
	files, err := fs.Glob(FS, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]string{}
	for _, name := range files {
		num, _, _ := strings.Cut(name, "_")
		if prev, ok := seen[num]; ok {
			t.Errorf("%s and %s share number %s", prev, name, num)
		}
		seen[num] = name
		if old, ok := retired[num]; ok && old != name {
			t.Errorf("%s reuses retired number %s (was %s)", name, num, old)
		}
	}
}
