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
