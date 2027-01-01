// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPrivateSnapshot(t *testing.T) {
	p := loginPlan(t)
	p.Goal = "Login <script>alert('test')</script>"
	g := gateway{board: newBoard(p), project: p.Project, now: time.Now}
	if err := g.record(nil, "lock", ""); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "work.html")
	if err := g.export(file); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	html := string(raw)
	for _, token := range []string{"Board", "Coverage", "Network", "Activity", "@ada", "web/login", "password", "&lt;script&gt;", "default-src 'none'", "Private snapshot", "0 of 5 approved"} {
		if !strings.Contains(html, token) {
			t.Fatalf("missing %s", token)
		}
	}
	for _, token := range []string{"<script", "https://", "<no value>", "ZgotmplZ"} {
		if strings.Contains(html, token) {
			t.Fatalf("unexpected %s", token)
		}
	}
	if g.export(file) == nil {
		t.Fatal("snapshot overwrite")
	}
}
func TestStrictCommandSyntax(t *testing.T) {
	for _, arg := range []string{"", "board other", "approve x 0", "start ../x 1", "submit x 1", "start x -1", "approve x 2 ben", "assign x 1", "approve x", "invite eva fp", "network x"} {
		if _, ok := parseTicket(strings.Fields(arg)); ok {
			t.Fatal(arg)
		}
	}
}
