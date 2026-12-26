// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func TestVerificationRunsOnlyThisMachinesCommand(t *testing.T) {
	root, base := fakeTaskRepo(t)
	if err := os.WriteFile(filepath.Join(root, "change.txt"), []byte("x\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "-C", root, "add", "change.txt").CombinedOutput(); err != nil {
		t.Fatalf("git add: %s", out)
	}
	if out, err := exec.Command("git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "change").CombinedOutput(); err != nil {
		t.Fatalf("git commit: %s", out)
	}
	head := git(root, "rev-parse", "HEAD")
	t.Setenv("MEMRO_LAND_TEST_COMMAND", "true")
	_, err := verifyTaskResult(context.Background(), root, root, base, head, "touch pwned", "host")
	var failure *verificationError
	if !errors.As(err, &failure) || failure.Reason != "test_command_not_allowed" {
		t.Fatalf("a command chosen on the server must not run: %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(root, "pwned")); statErr == nil {
		t.Fatal("the server's command ran")
	}
}

func TestVerificationTestsAreSandboxed(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("sandbox-exec is macOS; bwrap is checked where installed")
	}
	worktree, outside := t.TempDir(), t.TempDir()
	t.Setenv("MEMRO_LAND_TEST_UNSANDBOXED", "")
	t.Setenv("GITHUB_TOKEN", "ghp_secret")
	home, _ := os.UserHomeDir()
	target := filepath.Join(home, ".memro-sandbox-probe")
	defer os.Remove(target)
	run := func(command string) error {
		cmd, err := sandboxedTest(context.Background(), command, worktree)
		if err != nil {
			t.Fatal(err)
		}
		return cmd.Run()
	}
	if err := run("echo ok > result.txt"); err != nil {
		t.Fatalf("tests may write in their worktree: %v", err)
	}
	if err := run("echo x > " + target); err == nil {
		t.Fatal("tests must not write outside the worktree and caches")
	}
	if err := run(`test -z "$GITHUB_TOKEN"`); err != nil {
		t.Fatal("tokens must not reach the tests")
	}
	_ = outside
}
