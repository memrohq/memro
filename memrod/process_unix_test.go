// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//go:build unix

package main

import (
	"context"
	"errors"
	"syscall"
	"testing"
	"time"
)

func TestPhase1StopKillsGrandchild(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	// Both the agent and its child exit on interrupt. The grandchild
	// ignores it and holds stdout open, forcing a full process-group sweep.
	grandchild := `trap "" INT TERM; printf '{"pid":%s}\n' "$$"; exec sleep 60`
	child := `/bin/sh -c "$1" & wait`
	leader := `trap 'exit' INT; /bin/sh -c "$1" child "$2" & wait`
	p, err := start(ctx, t.TempDir(), "/bin/sh", []string{"-c", leader, "leader", child, grandchild})
	if err != nil {
		t.Fatal(err)
	}
	ids := make(chan int, 1)
	p.read(driverArgs{limits: testLimits(t)}, func(m map[string]any) { ids <- int(m["pid"].(float64)) })
	var pid int
	select {
	case pid = <-ids:
	case <-ctx.Done():
		t.Fatal("grandchild did not start")
	}
	if pid <= 1 || syscall.Kill(pid, 0) != nil {
		t.Fatalf("grandchild %d is not alive", pid)
	}
	p.stop()
	done := make(chan error, 1)
	go func() { done <- p.wait() }()
	select {
	case <-done:
	case <-time.After(4 * time.Second):
		syscall.Kill(pid, syscall.SIGKILL)
		t.Fatal("grandchild kept the agent pipe open after stop")
	}
	waitUntil(t, func() bool { return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) })
}
