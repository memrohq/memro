// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db

import (
	"testing"
	"time"
)

func TestBypassAuditKey(t *testing.T) {
	at := time.Unix(300, 0)
	key := bypassAuditID("system:a", "quota", at)
	if key != bypassAuditID("system:a", "quota", at.Add(299*time.Second)) {
		t.Fatal("same window changed id")
	}
	if key == bypassAuditID("system:a", "quota", at.Add(300*time.Second)) || key == bypassAuditID("system:b", "quota", at) || key == bypassAuditID("system:a", "upkeep", at) {
		t.Fatal("different windows, actors or reasons coalesced")
	}
}
