// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"encoding/json"
	"testing"

	"github.com/memrohq/memro/server/internal/store"
)

func TestDeadlockBoardWaitingReasons(t *testing.T) {
	for _, kind := range []string{"wait_cycle", "task_cycle", "idle_hold", "long_wait"} {
		const message = "alice waits for bob."
		items := boardWaitingReasons([]store.Stuck{{Kind: kind, Message: message}, {Kind: "unanswered", NeedsHuman: true, Message: "Approval requested."}})
		raw, err := json.Marshal(items)
		if err != nil {
			t.Fatal(err)
		}
		var board []struct {
			Reason string `json:"waiting_reason"`
			Human  bool   `json:"needs_human"`
		}
		if err := json.Unmarshal(raw, &board); err != nil {
			t.Fatal(err)
		}
		if len(board) != 2 || board[0].Reason != message || !board[0].Human || board[1].Reason != "" || !board[1].Human {
			t.Fatalf("%s: %s", kind, raw)
		}
	}
}
