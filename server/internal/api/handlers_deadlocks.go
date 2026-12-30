// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import "github.com/memrohq/memro/server/internal/store"

// Flag a human review on the board after the ordinary stuck scan. Keep
// the agent's own status (in particular an approval) and inbox routing intact.
func boardWaitingReasons(items []store.Stuck) []store.Stuck {
	for i := range items {
		item := &items[i]
		switch item.Kind {
		case "wait_cycle", "task_cycle", "long_wait", "idle_hold":
			item.NeedsHuman = true
			item.WaitingReason = item.Message
		}
	}
	return items
}
