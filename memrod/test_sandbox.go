// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// Verification runs code an agent wrote, so it runs sandboxed: it may write only
// to the task's worktree, temp and build caches, reach only this computer over
// the network, and it gets no tokens, keys or passwords from the environment.
// MEMRO_LAND_TEST_UNSANDBOXED=1 is the person's choice to run it without one.

var secretEnv = regexp.MustCompile(`(?i)(token|secret|passw(or)?d|api_?key|credential|private_?key)|^(MEMRO|AWS|GH|GITHUB|NPM|ANTHROPIC|OPENAI)_`)

func testEnv() []string {
	var env []string
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if !secretEnv.MatchString(name) {
			env = append(env, kv)
		}
	}
	return env
}

// writable lists the folders tests may write to, resolved (macOS's /tmp is /private/tmp).
func writable(worktree string) []string {
	home, _ := os.UserHomeDir()
	cache, _ := os.UserCacheDir()
	dirs := []string{worktree, os.TempDir(), cache}
	if home != "" {
		dirs = append(dirs, filepath.Join(home, ".npm"), filepath.Join(home, ".cache"), filepath.Join(home, "go"))
	}
	var out []string
	for _, d := range dirs {
		if d == "" {
			continue
		}
		if r, err := filepath.EvalSymlinks(d); err == nil {
			out = append(out, r)
		}
	}
	return out
}

func sandboxedTest(ctx context.Context, command, worktree string) (*exec.Cmd, error) {
	var cmd *exec.Cmd
	switch {
	case os.Getenv("MEMRO_LAND_TEST_UNSANDBOXED") == "1":
		if runtime.GOOS == "windows" {
			cmd = exec.CommandContext(ctx, "cmd.exe", "/d", "/s", "/c", command)
		} else {
			cmd = exec.CommandContext(ctx, "sh", "-lc", command)
		}
	case runtime.GOOS == "darwin":
		profile := "(version 1)(allow default)(deny network-outbound (remote ip))(allow network-outbound (remote ip \"localhost:*\"))(deny file-write*)" +
			"(allow file-write* (literal \"/dev/null\") (literal \"/dev/zero\") (regex #\"^/dev/(fd|tty|ptmx|pts)\")"
		for _, d := range writable(worktree) {
			profile += fmt.Sprintf(" (subpath %q)", d)
		}
		profile += ")"
		cmd = exec.CommandContext(ctx, "/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-lc", command)
	case runtime.GOOS == "linux":
		bwrap, err := exec.LookPath("bwrap")
		if err != nil {
			return nil, errors.New("verification tests need a sandbox: install bubblewrap (bwrap), or set MEMRO_LAND_TEST_UNSANDBOXED=1 to run them without one")
		}
		args := []string{"--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--die-with-parent"}
		for _, d := range writable(worktree) {
			args = append(args, "--bind", d, d)
		}
		cmd = exec.CommandContext(ctx, bwrap, append(args, "/bin/sh", "-lc", command)...)
	default:
		return nil, errors.New("verification tests can't be sandboxed on this system: run them yourself, or set MEMRO_LAND_TEST_UNSANDBOXED=1")
	}
	cmd.Dir = worktree
	cmd.Env = testEnv()
	return cmd, nil
}
