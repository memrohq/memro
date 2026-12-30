// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testLimits(t *testing.T) limits {
	t.Helper()
	for _, k := range []string{"MAX_AGENTS", "MEM_CLAUDE_MB", "CPU_CLAUDE", "MEM_CODEX_MB", "CPU_CODEX", "LOG_MB", "LOG_KEEP", "OUTPUT_BYTES", "FRAME_BYTES", "ACTIVITY_LINES", "CONTROL_SLOTS"} {
		t.Setenv("MEMROD_"+k, "")
	}
	l, err := readLimits()
	if err != nil {
		t.Fatal(err)
	}
	return l
}

func TestPhase1HostMeasurements(t *testing.T) {
	r, err := sampleHost()
	if err != nil || r.freeMiB < 0 || r.cores <= 0 || r.load < 0 {
		t.Fatalf("host resources: %+v %v", r, err)
	}
}

func waitUntil(t *testing.T, ok func() bool) {
	t.Helper()
	end := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(end) {
			t.Fatal("timed out waiting for runtime")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A separate supervisor holding a real OS lock. Closing stdin simulates
// normal completion. Killing it leaves the ticket behind without a lock.
func TestPhase1Supervisor(t *testing.T) {
	if os.Getenv("MEMROD_FAKE") != "supervisor" {
		return
	}
	l, err := readLimits()
	if err != nil {
		t.Fatal(err)
	}
	s := localScheduler(l)
	s.retry = 10 * time.Millisecond
	release, err := s.acquire(t.Context(), "codex", io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Println("active")
	io.Copy(io.Discard, os.Stdin)
	release("completed")
}

func TestPhase1SharedCap(t *testing.T) {
	l := testLimits(t)
	t.Setenv("MEMRO_HOME", t.TempDir())
	t.Setenv("MEMROD_MAX_AGENTS", "2")
	t.Setenv("MEMROD_FAKE", "supervisor")
	s := localScheduler(l)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	type child struct {
		cmd *exec.Cmd
		in  io.WriteCloser
		out *syncBuffer
	}
	var children []child
	for range 5 {
		cmd := exec.CommandContext(ctx, claudeBin, "-test.run=^TestPhase1Supervisor$")
		out := new(syncBuffer)
		cmd.Stdout, cmd.Stderr = out, os.Stderr
		in, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err = cmd.Start(); err != nil {
			t.Fatal(err)
		}
		children = append(children, child{cmd, in, out})
	}
	defer func() {
		cancel()
		for _, c := range children {
			if c.cmd.ProcessState == nil {
				c.cmd.Wait()
			}
		}
	}()
	check := func(n int) {
		t.Helper()
		waitUntil(t, func() bool {
			var b bytes.Buffer
			if err := s.status(&b); err != nil {
				t.Fatal(err)
			}
			active := 0
			for _, c := range children {
				if c.cmd.ProcessState == nil && strings.Contains(c.out.String(), "active") {
					active++
				}
			}
			if active > 2 {
				t.Fatalf("cap exceeded by %d agents", active)
			}
			return active == min(n, 2) && strings.Contains(b.String(), fmt.Sprintf("%d active (limit 2), %d queued", min(2, n), max(0, n-2))) && strings.Count(b.String(), "waiting for capacity") == max(0, n-2)
		})
	}
	for n := len(children); n > 0; n-- {
		check(n)
		for _, c := range children {
			if c.cmd.ProcessState != nil || !strings.Contains(c.out.String(), "active") {
				continue
			}
			if n == 5 {
				if err := c.cmd.Process.Kill(); err != nil {
					t.Fatal(err)
				}
				c.cmd.Wait()
			} else {
				c.in.Close()
				if err := c.cmd.Wait(); err != nil {
					t.Fatal(err)
				}
			}
			break
		}
	}
	var b bytes.Buffer
	if err := s.status(&b); err != nil || !strings.Contains(b.String(), "0 active (limit 4), 0 queued") {
		t.Fatalf("leaked ticket: %s %v", b.String(), err)
	}
}

func TestPhase1ResourceAdmission(t *testing.T) {
	l := testLimits(t)
	if l.agents != 4 || l.need("claude-code") != (estimate{512, .5}) || l.codex != (estimate{256, .25}) {
		t.Fatalf("defaults: %+v", l)
	}
	var sample atomic.Value
	sample.Store(resources{768, 1.25, 2})
	s := scheduler{l, t.TempDir(), func() (resources, error) { return sample.Load().(resources), nil }, 5 * time.Millisecond}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	release, err := s.acquire(ctx, "codex", io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	defer release("completed")
	sample.Store(resources{767, 1.25, 2})
	out := new(syncBuffer)
	done := make(chan error, 1)
	go func() {
		release, err := s.acquire(ctx, "claude-code", out)
		if err == nil {
			release("completed")
		}
		done <- err
	}()
	for _, reason := range []string{"waiting for memory", "waiting for CPU"} {
		waitUntil(t, func() bool { return strings.Contains(out.String(), reason) })
		var b bytes.Buffer
		if err := s.status(&b); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"1 active (limit 4), 1 queued", "MiB free memory", "CPU load", reason} {
			if !strings.Contains(b.String(), want) {
				t.Fatalf("missing %q: %s", want, b.String())
			}
		}
		sample.Store(resources{768, 1.26, 2})
	}
	sample.Store(resources{768, 1.25, 2})
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// A Codex task fits where Claude would not.
	sample.Store(resources{512, 1.5, 2})
	finish, err := s.acquire(ctx, "codex", io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	finish("completed")
}

func TestPhase1CancelledQueueAndOverrides(t *testing.T) {
	testLimits(t)
	for k, v := range map[string]string{"MAX_AGENTS": "1", "MEM_CLAUDE_MB": "100", "MEM_CODEX_MB": "200", "CPU_CLAUDE": "0.2", "CPU_CODEX": "0.3", "LOG_MB": "2", "LOG_KEEP": "1", "ACTIVITY_LINES": "8", "FRAME_BYTES": "8192", "OUTPUT_BYTES": "1024", "CONTROL_SLOTS": "2"} {
		t.Setenv("MEMROD_"+k, v)
	}
	l, err := readLimits()
	if err != nil || l != (limits{1, estimate{100, .2}, estimate{200, .3}, 2 << 20, 1, 1024, 8192, 8, 2}) {
		t.Fatalf("%+v %v", l, err)
	}
	s := scheduler{l, t.TempDir(), func() (resources, error) { return resources{99, 0, 8}, nil }, time.Second}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	out := new(syncBuffer)
	go func() { _, err := s.acquire(ctx, "claude", out); done <- err }()
	waitUntil(t, func() bool { return strings.Contains(out.String(), "waiting for memory") })
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	var b bytes.Buffer
	if err := s.status(&b); err != nil || !strings.Contains(b.String(), "0 queued") {
		t.Fatalf("%v %s", err, b.String())
	}
	t.Setenv("MEMROD_CPU_CODEX", "NaN")
	if _, err := readLimits(); err == nil {
		t.Fatal("invalid CPU accepted")
	}
}

func TestPhase1LogRotation(t *testing.T) {
	l := testLimits(t)
	if l.logBytes != 10<<20 || l.keep != 3 {
		t.Fatalf("defaults: %+v", l)
	}
	s := scheduler{limits: l, dir: t.TempDir()}
	s.logBytes = 64
	for i := range 12 {
		if err := s.logEvent(ticket{ID: fmt.Sprintf("task-%02d", i), Adapter: "claude"}, "admitted"); err != nil {
			t.Fatal(err)
		}
	}
	files, err := os.ReadDir(s.dir)
	if err != nil || len(files) != 4 {
		t.Fatalf("retained %d files: %v", len(files), err)
	}
	for i, f := range files {
		b, err := os.ReadFile(filepath.Join(s.dir, f.Name()))
		if err != nil || len(b) > 64 || !bytes.Contains(b, fmt.Appendf(nil, "task-%02d", 11-i)) {
			t.Fatalf("%s: %s %v", f.Name(), b, err)
		}
	}
}
