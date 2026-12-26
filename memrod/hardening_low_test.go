// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"os"
	"strings"
	"testing"
)

func TestOnlyMemrosOwnToolsSkipTheQuestion(t *testing.T) {
	for name, want := range map[string]bool{
		"mcp__memro__recall": true, "mcp__memro__claim_task": true,
		"mcp__memro__delete_memory": false, "mcp__memro__export_memories": false,
		"mcp__memro__run_shell": false, "mcp__memroevil__recall": false, "Bash": false,
	} {
		if ownTool(name) != want {
			t.Errorf("ownTool(%q) = %v, want %v", name, !want, want)
		}
	}
}

func TestTaskFileIsPrivateAndRedacted(t *testing.T) {
	t.Setenv("MEMRO_HOME", t.TempDir())
	writeTask("codex:1", "Approve: Bash GITHUB_TOKEN=ghp_abcdefghijklmnopqrstu npm publish")
	info, err := os.Stat(sessionFile("task", "codex:1", ".txt"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("task file mode: %v %v", info, err)
	}
	if strings.Contains(readTask("codex:1"), "ghp_abc") {
		t.Fatal("the token must be redacted")
	}
}
