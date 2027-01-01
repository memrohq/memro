// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"bytes"
	"net/netip"
	"path/filepath"
	"strings"
	"testing"
)

type terminalInput func([]byte) (int, error)

func (read terminalInput) Read(p []byte) (int, error) { return read(p) }

func TestJoinRetriesWithOriginalIdentity(t *testing.T) {
	g, cert := boardFixture(t, coordinator{})
	var output bytes.Buffer
	var fp string
	var writes int
	var prompted bool
	state := filepath.Join(t.TempDir(), "state")
	input := terminalInput(func(p []byte) (int, error) {
		if fp == "" {
			line, _, _ := strings.Cut(output.String(), "\n")
			fp = strings.TrimPrefix(line, "Give the host this device fingerprint: ")
			code, err := g.inviteAs("device", fp, "ada")
			if err != nil {
				t.Fatal(err)
			}
			g.mu.Lock()
			g.board.persist = func(s boardState) error {
				writes++
				if writes == 1 {
					return saveState(filepath.Join(state, "missing", "state"), s)
				}
				return saveState(state, s)
			}
			g.mu.Unlock()
			return copy(p, invitation(g.addr, g.project, cert, code)+"\n"), nil
		}
		if prompted || !strings.Contains(output.String(), "type retry") {
			t.Fatal("expected explicit retry prompt")
		}
		prompted = true
		return copy(p, "retry\nquit\n"), nil
	})
	if err := join(netip.MustParseAddrPort(g.addr), g.project, bufio.NewScanner(input), &output); err != nil {
		t.Fatal(err)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if !prompted || writes != 2 || len(g.members) != 1 || g.members[fp] == nil || !g.members[fp].paired || len(g.board.History) != 2 || g.board.History[1].Action != "paired" {
		t.Fatal("expected one device, two save attempts and one committed pairing")
	}
}
