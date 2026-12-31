// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"

	tea "github.com/charmbracelet/bubbletea"
)

func TestBoardNotificationOptIn(t *testing.T) {
	for _, value := range []string{"", "0", "true"} {
		cmd, stop := boardNotification(t.Context(), "linux", value)
		stop()
		if cmd != nil {
			t.Fatalf("unexpected opt-in for %q", value)
		}
	}
	cmd, stop := boardNotification(t.Context(), "unsupported", "1")
	stop()
	if cmd != nil {
		t.Fatal("unsupported desktop should keep just the bell")
	}
	for system, helper := range map[string]string{"darwin": "/usr/bin/osascript", "linux": "notify-send", "windows": "powershell.exe"} {
		args := notificationArgs(system)
		if len(args) == 0 || args[0] != helper || !strings.Contains(strings.Join(args, " "), "An agent is waiting for you.") {
			t.Fatalf("%s notification: %v", system, args)
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		cmd, shutdown := boardNotification(ctx, system, "1")
		defer shutdown()
		if cmd == nil || cmd() != nil {
			t.Errorf("%s: a cancelled notification must not update the board", system)
		}
	}
}

func TestBoardAlertsOnNewWaitOnly(t *testing.T) {
	alerts := 0
	b := boardModel{notify: func() tea.Msg { alerts++; return nil }}
	wait := boardAgent{Session: "a", State: "waiting_for_you"}
	other := boardAgent{Session: "b", State: "waiting_for_input"}
	waiting := boardLoaded{data: boardData{Agents: []boardAgent{wait, other}}}
	if b.waitingAlert(waiting) != nil {
		t.Fatal("opening the board should be quiet")
	}
	b.loaded = true
	if b.waitingAlert(boardLoaded{data: waiting.data, err: errors.New("offline")}) != nil {
		t.Fatal("failed refresh should not notify")
	}
	cmd := b.waitingAlert(waiting)
	if cmd == nil || alerts != 0 {
		t.Fatal("a new wait should queue an asynchronous notification")
	}
	cmd()
	if alerts != 1 {
		t.Fatal("multiple new waits should produce one notification")
	}
	b.data = waiting.data
	if b.waitingAlert(waiting) != nil || b.waitingAlert(boardLoaded{}) != nil {
		t.Fatal("unchanged or cleared waits should be quiet")
	}
}

func TestBoardNotificationShutdown(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		reaped := make(chan struct{})
		cancelled := make(chan struct{})
		notify, shutdown := notificationWorker(t.Context(), func(ctx context.Context) {
			calls++
			<-ctx.Done()
			close(cancelled)
			<-reaped
		})
		go notify()
		synctest.Wait()
		notify() // coalesced during delivery
		done := make(chan struct{})
		go func() { shutdown(); close(done) }()
		synctest.Wait()
		select {
		case <-cancelled:
		default:
			t.Fatal("shutdown did not cancel the helper")
		}
		select {
		case <-done:
			t.Fatal("shutdown returned before the helper exited")
		default:
		}
		close(reaped)
		<-done
		notify() // queued before shutdown but dispatched afterwards
		if calls != 1 {
			t.Fatalf("got %d deliveries, want one", calls)
		}
	})
}
