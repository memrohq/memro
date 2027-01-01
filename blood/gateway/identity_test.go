// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

func TestRenewRequiresExpiredIdentityAndTerminalConsent(t *testing.T) {
	keys := memoryKeys{}
	renew := func(input string, tty bool) error {
		return command(t.Context(), []string{"renew"}, keys, bufio.NewScanner(strings.NewReader(input)), tty)
	}
	if renew("renew\n", true) == nil || len(keys) != 0 {
		t.Fatal("renew initialized a missing identity")
	}
	makePair := func(years int) string {
		t.Helper()
		v, err := generateIdentity(time.Now().AddDate(years, 0, 0))
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	future := makePair(1)
	for _, v := range []string{"broken", future, makePair(0)} {
		keys["device"] = v
		if renew("renew\n", true) == nil || keys["device"] != v {
			t.Fatal("renew replaced a non-expired or damaged identity")
		}
	}
	if _, err := parseIdentity(future); err == nil {
		t.Fatal("accepted not-yet-valid certificate")
	}
	expired := makePair(-2)
	keys["device"] = expired
	if err := command(t.Context(), []string{"id"}, keys, nil, false); !errors.Is(err, expiredIdentity) || !strings.Contains(err.Error(), "gateway renew") {
		t.Fatalf("missing recovery instructions: %v", err)
	}
	if renew("renew\n", false) == nil || renew("yes\n", true) == nil || renew("", true) == nil || keys["device"] != expired {
		t.Fatal("renewed without explicit terminal consent")
	}
	if err := renew("renew\n", true); err != nil {
		t.Fatal(err)
	}
	replacement := keys["device"]
	if _, err := identity(keys); err != nil || replacement == expired {
		t.Fatalf("failed to renew: %v", err)
	}
	if _, err := installIdentity(keys, expired); err == nil || keys["device"] != replacement {
		t.Fatal("stale confirmation replaced a new identity")
	}
}

// A test-only shared store. Every child models the same initial miss,
// even if another process has already completed installation.
type processKeys struct {
	dir    string
	missed bool
}

func (k *processKeys) lockIdentity() (func(), error) {
	return lockDevice(k.dir)
}
func (k *processKeys) get(name string) (string, error) {
	if !k.missed {
		k.missed = true
		return "", keyring.ErrNotFound
	}
	data, err := os.ReadFile(filepath.Join(k.dir, name))
	if os.IsNotExist(err) {
		// Make concurrent, unlocked read/create sequences overlap.
		time.Sleep(100 * time.Millisecond)
		return "", keyring.ErrNotFound
	}
	return string(data), err
}

func (k *processKeys) set(name, value string) error {
	// Report any second write, even if the first process has exited.
	f, err := os.OpenFile(filepath.Join(k.dir, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(value)
	return err
}

func TestIdentityConcurrentFirstUse(t *testing.T) {
	const env = "GATEWAY_TEST_CHILD_DIR"
	if dir := os.Getenv(env); dir != "" {
		id, err := identity(&processKeys{dir: dir})
		if err != nil {
			t.Fatal(err)
		}
		fmt.Println(pin(id.Leaf))
		return
	}
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	var group sync.WaitGroup
	var pins [4]string
	for i := range pins {
		group.Go(func() {
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestIdentityConcurrentFirstUse$")
			cmd.Env = append(os.Environ(), env+"="+dir)
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Errorf("child: %v %s", err, output)
				return
			}
			pins[i], _, _ = strings.Cut(string(output), "\n")
		})
	}
	group.Wait()
	raw, err := os.ReadFile(filepath.Join(dir, "device"))
	if err != nil {
		t.Fatal(err)
	}
	id, err := parseIdentity(string(raw))
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range pins {
		if p != pin(id.Leaf) {
			t.Fatal("children did not return the same stored identity")
		}
	}
}
