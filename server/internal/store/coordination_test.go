// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import "testing"

func TestNormalizeResource(t *testing.T) {
	for in, want := range map[string]string{
		"  billing ":              "billing",
		"./src//auth.go":          "src/auth.go",
		"src/a/../b.go":           "src/b.go",
		`C:\Work\Repo\src\a.go`:   "c:/Work/Repo/src/a.go",
		"https://x.example//a//b": "https://x.example//a//b",
		"Billing Service":         "Billing Service",
		"":                        "",
	} {
		if got := NormalizeResource(in); got != want {
			t.Errorf("NormalizeResource(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNormalizeCoordinationIdentityParts(t *testing.T) {
	if got := NormalizeCoordinationSession("  codex:Window-1  "); got != "codex:Window-1" {
		t.Fatalf("session = %q", got)
	}
	if got := NormalizeMachineID("  WORKSTATION-A  "); got != "workstation-a" {
		t.Fatalf("machine = %q", got)
	}
	if got := NormalizeRepoID("  ABCDEF0123  "); got != "abcdef0123" {
		t.Fatalf("repo = %q", got)
	}
	web := NormalizeRepoID("https://GitHub.com/MemroHQ/MemRo.git")
	ssh := NormalizeRepoID("git@github.com:memrohq/memro.git")
	if web != ssh || len(web) != 64 {
		t.Fatalf("repo aliases differ: https=%q ssh=%q", web, ssh)
	}
	full := NormalizeResourceForRepo("memrohq/memro/server\\internal\\api.go", "https://github.com/memrohq/memro.git")
	short := NormalizeResourceForRepo("memro/server/internal/api.go", "git@github.com:memrohq/memro.git")
	if full != "memro/server/internal/api.go" || short != full {
		t.Fatalf("canonical resource aliases differ: full=%q short=%q", full, short)
	}
	if got := NormalizeResourceForRepo(`memrohq/memro/cli\a.js`, web, "memro"); got != "memro/cli/a.js" {
		t.Fatalf("hashed repo resource = %q, want memro/cli/a.js", got)
	}
	canonical := "memro/server/internal/api.go"
	if got := NormalizeResourceForRepo(canonical, web); got != canonical {
		t.Fatalf("canonical hashed-repo path changed: %q", got)
	}
	if got := NormalizeResourceForRepo("memrohq/memro/server/internal/api.go", web, "memro"); got != canonical {
		t.Fatalf("owner-prefixed hashed-repo path = %q, want %q", got, canonical)
	}
	if got := NormalizeResourceForRepo("repo/nested/path/file.go", ""); got != "repo/nested/path/file.go" {
		t.Fatalf("unscoped canonical path changed: %q", got)
	}
	if got := NormalizeRepoID("https://github.com/memrohq/memro.git"); got != "b702e9bff111d6f58c34bfa4c0023f2906ee00ebdbb9abac37dcec45bec34b3f" {
		t.Fatalf("repo ID differs from CLI repoIdentity hash: %q", got)
	}
}
