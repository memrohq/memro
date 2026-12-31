// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Optional go test overlay for server/internal/api. The Node client uses
// the loopback fixture and a disposable home.
package api_test

import (
	"os"
	"os/exec"
	"testing"
)

func TestBloodAssignment(t *testing.T) {
	for _, scenario := range []string{"named", "pool"} {
		t.Run(scenario, func(t *testing.T) {
			e := setup(t)
			_, owner := e.newTeam()
			home := t.TempDir()
			cmd := exec.CommandContext(t.Context(), "node", "blood/model/replay/assignment.mjs", scenario)
			cmd.Dir = "../../.."
			cmd.Env = []string{
				"PATH=" + os.Getenv("PATH"), "HOME=" + home,
				"MEMRO_HOME=" + home, "USERPROFILE=" + home,
				"MODEL_SERVER=" + e.srv.URL, "MODEL_KEY=" + owner.key,
			}
			output, err := cmd.CombinedOutput()
			t.Logf("replay %s: %s", scenario, output)
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}
