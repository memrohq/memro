// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	symbolScope = "user:fixture"
	changeLogin = `{"name":"login","kind":"function","file":"auth/login.ts","contract_changed":true}`
	useLogin    = `{"name":"login","file":"auth/login.ts"}`
)

func symbolLease(session, branch, changed, used string) Lease {
	return Lease{ScopeKey: symbolScope, Resource: "agents/" + session, HolderSession: session,
		Status: json.RawMessage(`{"v":1,"repo":"memro","state":"working","branch":"` + branch + `",
            "changed_files":[{"path":"api/session.ts"}],
            "changed_symbols":[` + changed + `],"used_symbols":[` + used + `]}`)}
}

func TestSharedDeclarationAcrossDifferentCommits(t *testing.T) {
	changed := func(cid string) string {
		return strings.Replace(changeLogin, `"kind"`, `"contract_id":`+cid+`,"kind"`, 1)
	}
	same := changed(`"0123456789abcdef0123456789abcdef"`)
	other := changed(`"fedcba9876543210fedcba9876543210"`)
	for _, tc := range []struct {
		name, left, right string
		want              int
	}{
		{"shared API", same, same, 0},
		{"different signature", same, other, 1},
		{"caller only", same, "", 1},
		{"legacy caller", same, changeLogin, 1},
		{"invalid hint", changed("123"), changed("123"), 1},
		{"invalid hex", changed(`"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"`), changed(`"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"`), 1},
		{"different path", same, strings.Replace(same, "auth/", "other/", 1), 1},
		{"ambiguous receiver", same, same + "," + other, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			active := []Lease{symbolLease("a", "feature", tc.left, ""), symbolLease("b", "integration", tc.right, useLogin)}
			if got := SymbolConflicts(symbolScope, active, nil, nil); len(got) != tc.want {
				t.Fatalf("got %d conflicts, want %d", len(got), tc.want)
			}
		})
	}
}

func TestSymbolConflictsEvidence(t *testing.T) {
	for _, tc := range []struct{ name, change, use, severity string }{
		{"v1 signature and changed call", changeLogin, useLogin, "high"},
		{"return type", `{"name":"login","file":"auth/login.ts","changes":["return"],"contract_changed":true}`, useLogin, "high"},
		{"removed without flag", `{"name":"login","file":"auth/login.ts","changes":["removed"]}`, useLogin, "high"},
		{"rename matches old import", `{"name":"authenticate","previous_name":"login","file":"auth/new.ts","previous_file":"auth/login.ts","changes":["renamed"]}`, `{"name":"login","kind":"import","defined_in":"auth/login.ts","file":"api/session.ts"}`, "high"},
		{"new name already adopted", `{"name":"login","previous_name":"oldLogin","file":"auth/login.ts","contract_changed":true}`, useLogin, ""},
		{"explicit existing call in edited file", changeLogin, `{"name":"login","file":"api/session.ts","defined_in":"auth/login.ts","new_use":false}`, "medium"},
		{"existing use with caller metadata", changeLogin, `{"name":"login","file":"auth/login.ts","used_in":"api/session.ts","new_use":false}`, "medium"},
		{"existing use in untouched file", changeLogin, `{"name":"login","defined_in":"auth/login.ts","file":"api/other.ts","new_use":false}`, ""},
		{"unresolved reference", changeLogin, `{"name":"login"}`, "low"},
		{"unresolved definition", `{"name":"login","removed":true}`, useLogin, "low"},
		{"unresolved parser path", changeLogin, `{"name":"login","defined_in":"","file":"api/session.ts"}`, "low"},
		{"body only", `{"name":"login","file":"auth/login.ts","contract_changed":false}`, useLogin, ""},
		{"unknown contract", `{"name":"login","file":"auth/login.ts","contract_changed":null}`, useLogin, ""},
		{"known other definition", changeLogin, `{"name":"login","defined_in":"other/login.ts"}`, ""},
		{"name is case sensitive", changeLogin, `{"name":"Login","file":"auth/login.ts"}`, ""},
		{"Git path case", changeLogin, `{"name":"login","file":"Auth/login.ts"}`, ""},
		{"real directory named like repo", changeLogin, `{"name":"login","file":"memro/auth/login.ts"}`, ""},
		{"Windows separators", changeLogin, `{"name":"login","file":"auth\\login.ts"}`, "high"},
		{"absolute Windows path", changeLogin, `{"name":"login","file":"C:\\auth\\login.ts"}`, ""},
		{"absolute macOS path", changeLogin, `{"name":"login","file":"/Users/dev/auth/login.ts"}`, ""},
		{"traversal", changeLogin, `{"name":"login","file":"../auth/login.ts"}`, ""},
		{"private status", changeLogin, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := symbolLease("alice", "feature", tc.change, "")
			b := symbolLease("bob", "caller", "", tc.use)
			got := SymbolConflicts(symbolScope, []Lease{a, b}, nil, nil)
			if tc.severity == "" {
				if len(got) != 0 {
					t.Fatalf("unexpected match: %+v", got)
				}
				return
			}
			if len(got) != 1 || got[0].Severity != tc.severity || got[0].Symbol != "login" ||
				got[0].ChangedBy != "alice" || got[0].UsedBy != "bob" ||
				got[0].ChangedBranch != "feature" || got[0].UsedBranch != "caller" {
				t.Fatalf("want one %s login warning, got %+v", tc.severity, got)
			}
		})
	}
}

func TestSymbolConflictsLiveScope(t *testing.T) {
	a := symbolLease("alice", "feature", changeLogin, "")
	b := symbolLease("bob", "caller", "", useLogin)
	now := time.Now()
	local := Presence{Machine: "mac", Session: "bob", Resource: b.Resource, Status: b.Status, Since: now.Add(-time.Minute), UpdatedAt: now}
	count := func(want int, active []Lease, presence []Presence, history ...Lease) {
		t.Helper()
		if got := SymbolConflicts(symbolScope, active, presence, history); len(got) != want {
			t.Fatalf("want %d, got %+v", want, got)
		}
	}
	count(1, []Lease{a}, []Presence{local})
	count(1, []Lease{a, b}, []Presence{local})
	count(0, []Lease{a}, nil, b)
	count(0, []Lease{a, symbolLease("bob", "", "", useLogin)}, nil)
	count(0, []Lease{a, symbolLease("bob", "feature", "", useLogin)}, nil)
	for _, state := range []string{"finished", "stopped", "crashed"} {
		ended := b
		ended.Status = json.RawMessage(strings.Replace(string(b.Status), "working", state, 1))
		count(0, []Lease{a, ended}, []Presence{local})
		stopped := local
		stopped.Status = ended.Status
		stopped.UpdatedAt = now.Add(time.Second)
		count(0, []Lease{a}, []Presence{stopped, local})
		count(0, []Lease{a}, []Presence{local, stopped})
		ended.ReleasedAt = &now
		count(0, []Lease{a}, []Presence{local}, ended)
		count(1, []Lease{a, b}, nil, ended)
		resumed := local
		resumed.Since = now.Add(time.Second)
		count(1, []Lease{a}, []Presence{resumed}, ended)
		// The sender can be ahead of the database clock. An unchanged
		// session start still describes the run that just ended.
		skewed := ended
		skewed.CreatedAt = resumed.Since
		count(0, []Lease{a}, []Presence{resumed}, skewed)
		// A fresh run may start earlier on the same clock after correction.
		skewed.CreatedAt = now.Add(9 * time.Minute)
		resumed.Since = now.Add(5 * time.Minute)
		count(1, []Lease{a}, []Presence{resumed}, skewed)
		resumed.Since = skewed.CreatedAt.Add(time.Second)
		count(1, []Lease{a}, []Presence{resumed}, skewed)
		count(1, []Lease{a}, []Presence{local}, b, ended)
		ended.ScopeKey = "user:another"
		count(1, []Lease{a}, []Presence{local}, ended)
	}
	other := b
	other.ScopeKey = "tenant:other"
	count(0, []Lease{a, other}, nil)
	other = b
	other.Status = json.RawMessage(strings.Replace(string(b.Status), "memro", "other", 1))
	count(0, []Lease{a, other}, nil)
	other = b
	other.Resource = "memro/cli.js"
	count(0, []Lease{a, other}, nil)
	other = b
	other.Status = json.RawMessage("{")
	count(0, []Lease{a, other}, nil)
	local.RepoID = "one/memro"
	remote := Presence{Machine: "win", Session: "alice", Resource: a.Resource, Status: a.Status, RepoID: "two/memro"}
	count(0, nil, []Presence{remote, local})
	remote.RepoID = local.RepoID
	count(1, nil, []Presence{remote, local})
}

func TestSymbolConflictsStrongestOnceAndStableOrder(t *testing.T) {
	a := symbolLease("dev", "a", changeLogin+","+changeLogin, "")
	b := symbolLease("other", "b", "", `{"name":"login"},`+useLogin+","+useLogin)
	c := symbolLease("another", "c", "", `{"name":"login"}`)
	d := symbolLease("existing", "d", "", `{"name":"login","file":"auth/login.ts","used_in":"api/session.ts","new_use":false}`)
	got := SymbolConflicts(symbolScope, []Lease{a, b, c, d}, nil, nil)
	if len(got) != 3 || got[0].Severity != "high" || got[0].DefinedIn != "auth/login.ts" || got[1].Severity != "medium" || got[2].Severity != "low" ||
		!reflect.DeepEqual(got, SymbolConflicts(symbolScope, []Lease{c, d, b, a}, nil, nil)) {
		t.Fatalf("unexpected ordering or duplicates: %+v", got)
	}
}

// #291: schema, route and env contracts match by their namespaced name, at high
// severity, though a caller can't name the migration or route file.
func TestContractConflictsMatchByName(t *testing.T) {
	for _, tc := range []struct{ change, use string }{
		{`{"name":"column:users.email","kind":"column","file":"server/migrations/0080.sql","contract_changed":true,"changes":["renamed to email_address"]}`, `{"name":"column:users.email"}`},
		{`{"name":"route:/coordination/tasks/graph","kind":"route","file":"server/internal/api/server.go","contract_changed":true,"changes":["GET removed"]}`, `{"name":"route:/coordination/tasks/graph"}`},
		{`{"name":"env:MEMORY_SOFT_CAP","kind":"env","file":"server/config/config.go","contract_changed":true,"changes":["renamed to MEMORY_CAP_PER_AGENT"]}`, `{"name":"env:MEMORY_SOFT_CAP"}`},
	} {
		got := SymbolConflicts(symbolScope, []Lease{symbolLease("dev", "a", tc.change, ""), symbolLease("other", "b", "", tc.use)}, nil, nil)
		if len(got) != 1 || got[0].Severity != "high" || got[0].ChangedBy != "dev" || got[0].UsedBy != "other" || len(got[0].Changes) != 1 {
			t.Fatalf("%s: %+v", tc.use, got)
		}
		if !strings.Contains(got[0].Notice(), got[0].Changes[0]) {
			t.Fatalf("notice doesn't say how the contract changed: %q", got[0].Notice())
		}
	}
	// A plain code symbol with no file still matches only at low severity.
	if got := SymbolConflicts(symbolScope, []Lease{symbolLease("dev", "a", changeLogin, ""), symbolLease("other", "b", "", `{"name":"login"}`)}, nil, nil); len(got) != 1 || got[0].Severity != "low" {
		t.Fatalf("code symbol without a file: %+v", got)
	}
}

func TestSymbolConflictsIgnoreIdenticalCommittedSnapshot(t *testing.T) {
	a := symbolLease("codex:reviewer", "HEAD", changeLogin, "")
	b := symbolLease("codex:author", "feature", "", useLogin)
	stamp := func(l Lease, digest string) Lease {
		l.Status = json.RawMessage(strings.Replace(string(l.Status), `"v":1`, `"v":1,"symbol_snapshot":"`+digest+`"`, 1))
		return l
	}
	for _, invalid := range []string{"123", "true", "{}", "[]", "null"} {
		bad := a
		bad.Status = json.RawMessage(strings.Replace(string(a.Status), `"v":1`, `"v":1,"symbol_snapshot":`+invalid, 1))
		if got := SymbolConflicts(symbolScope, []Lease{bad, b}, nil, nil); len(got) != 1 {
			t.Errorf("invalid snapshot %s dropped a conflict", invalid)
		}
	}
	digest := strings.Repeat("a", 32)
	for _, tc := range []struct {
		left, right string
		want        int
	}{
		{digest, digest, 0}, {digest, strings.Repeat("b", 32), 1}, {digest, "", 1}, {"", "", 1}, {"bad", "bad", 1},
	} {
		active := []Lease{stamp(a, tc.left), stamp(b, tc.right)}
		if got := SymbolConflicts(symbolScope, active, nil, nil); len(got) != tc.want {
			t.Errorf("snapshots %q and %q: got %d conflicts, want %d", tc.left, tc.right, len(got), tc.want)
		}
	}
}
