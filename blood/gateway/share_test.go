// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestShareFileKeepsReviewAndConsentOnTerminal(t *testing.T) {
	path := filepath.Join(t.TempDir(), "edit.json")
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	text := strings.Repeat("x", 5000)
	payload := `{"Action":"edit","Operation":"op","Note":"note","Text":"` + text + `"}`
	write(payload)
	var preview strings.Builder
	review := func(file, input string) (request, error) {
		preview.Reset()
		return reviewChange(bufio.NewScanner(strings.NewReader(input)), &preview, file, "demo", "host-pin")
	}
	args := []string{"share", "192.168.0.1:9443", "demo", "--file", path}
	keys := memoryKeys{}
	if command(t.Context(), args, keys, nil, false) == nil || len(keys) != 0 {
		t.Fatal("accepted non-terminal file input")
	}
	for _, answer := range []string{"", "yes\n", "no\n"} {
		if _, err := review(path, answer); err == nil || !strings.Contains(preview.String(), text) {
			t.Fatal("missing preview or accepted without consent")
		}
	}
	q, err := review(path, "share\n")
	if err != nil || q.Text != text || !strings.Contains(preview.String(), "demo on host-pin") || !strings.Contains(preview.String(), text) || !strings.Contains(preview.String(), "Type share") {
		t.Fatalf("incomplete review: %v", err)
	}
	if pasted, err := review("", payload+"\nshare\n"); err != nil || pasted != q {
		t.Fatal("file and interactive paths differ")
	}
	boundary := payload + strings.Repeat(" ", maxRequestBytes-len(payload))
	write(boundary)
	if _, err := review(path, "share\n"); err != nil {
		t.Fatal(err)
	}
	for _, data := range []string{
		boundary + " ", payload + "\nshare\n", payload + "\n{}", "invalid JSON",
		strings.Replace(payload, `"Action"`, `"Project":"elsewhere","Action"`, 1),
		strings.Replace(payload, text, strings.Repeat("x", 10001), 1),
	} {
		write(data)
		if _, err := review(path, "share\n"); err == nil || preview.Len() != 0 {
			t.Fatal("invalid file reached confirmation")
		}
	}
}
