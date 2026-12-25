// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"time"
)

// maxStatusSkew is how far ahead of this server a stored stamp may be. Beyond
// it the machine's clock was wrong when it wrote the stamp. Trusting it would
// refuse every status sent after the clock is corrected.
const maxStatusSkew = 5 * time.Minute

type statusStamp struct {
	State     string `json:"state"`
	Machine   string `json:"machine"`
	EventAtMS *int64 `json:"event_at_ms"`
}

// staleStatus reports whether incoming happened before current. It follows
// staleStatus in cli/src/status.js: only stamps from the same machine compare,
// and older clients without a stamp keep arrival order.
func staleStatus(current, incoming json.RawMessage, now time.Time) bool {
	var cur, in statusStamp
	if json.Unmarshal(current, &cur) != nil || json.Unmarshal(incoming, &in) != nil ||
		cur.EventAtMS == nil || in.EventAtMS == nil ||
		(cur.Machine != "" && in.Machine != "" && cur.Machine != in.Machine) ||
		*cur.EventAtMS > now.Add(maxStatusSkew).UnixMilli() {
		return false
	}
	if *in.EventAtMS != *cur.EventAtMS {
		return *in.EventAtMS < *cur.EventAtMS
	}
	if in.State != "working" {
		return false
	}
	switch cur.State {
	case "idle", "finished", "stopped", "crashed":
		return true
	}
	return false
}
