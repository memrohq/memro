// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"time"

	tea "github.com/charmbracelet/bubbletea"
)

func (b boardModel) waitingAlert(msg boardLoaded) tea.Cmd {
	if msg.err != nil || !b.loaded || !newlyWaiting(b.data.Agents, msg.data.Agents) {
		return nil
	}
	fmt.Fprint(os.Stderr, "\a") // keep the bell even without a desktop helper
	return b.notify
}

// Everything shown on the lock screen is fixed text. Never put a session,
// repo, prompt or task in a command or a system notification.
func notificationArgs(platform string) []string {
	const message = "An agent is waiting for you. Open the Memro board."
	switch platform {
	case "darwin":
		return []string{"/usr/bin/osascript", "-e", `display notification "` + message + `" with title "Memro"`}
	case "linux":
		return []string{"notify-send", "Memro", message}
	case "windows":
		// Keep the tray icon alive briefly so Windows can deliver the balloon.
		return []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `
Add-Type -AssemblyName System.Windows.Forms
$icon = New-Object System.Windows.Forms.NotifyIcon
try {
  $icon.Icon = [System.Drawing.SystemIcons]::Information
  $icon.Visible = $true
  $icon.ShowBalloonTip(3000, 'Memro', '` + message + `', [System.Windows.Forms.ToolTipIcon]::Info)
  Start-Sleep -Seconds 3
} finally { $icon.Dispose() }`}
	}
	return nil
}

func boardNotification(ctx context.Context, platform, enabled string) (tea.Cmd, func()) {
	args := notificationArgs(platform)
	if enabled != "1" || len(args) == 0 {
		return nil, func() {}
	}
	return notificationWorker(ctx, func(deadline context.Context) {
		// A missing helper or a desktop that refuses notifications must not
		// interrupt the board. The terminal bell still works independently.
		_ = exec.CommandContext(deadline, args[0], args[1:]...).Run()
	})
}

func notificationWorker(parent context.Context, deliver func(context.Context)) (tea.Cmd, func()) {
	ctx, cancel := context.WithCancel(parent)
	busy := make(chan struct{}, 1)
	notify := func() tea.Msg {
		// Coalesce bursts while the previous alert is still being delivered.
		select {
		case busy <- struct{}{}:
			defer func() { <-busy }()
		default:
			return nil
		}
		if ctx.Err() != nil {
			return nil
		}
		deadline, stop := context.WithTimeout(ctx, 6*time.Second)
		defer stop()
		deliver(deadline)
		return nil
	}
	shutdown := func() {
		// Bubble Tea does not join its commands. Wait for Run to reap the
		// helper. Late commands check cancellation after taking the slot.
		cancel()
		busy <- struct{}{}
		<-busy
	}
	return notify, shutdown
}
