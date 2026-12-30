// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package domain

import "time"

// Validity describes when the assertion applies, independent of when it was
// recorded and of the event it mentions. The upper bound is exclusive.
// Unspecified status preserves legacy behavior. Plans need confirmation.
type Validity struct {
	ValidFrom  *time.Time `json:"valid_from,omitempty"`
	ValidUntil *time.Time `json:"valid_until,omitempty"`
	FactStatus string     `json:"fact_status,omitempty"`
}

func (v Validity) InactiveReason(at, fallback time.Time) string {
	if v.FactStatus == "planned" || v.FactStatus == "cancelled" {
		return v.FactStatus
	}
	if v.ValidUntil != nil && !at.Before(*v.ValidUntil) {
		return "expired"
	}
	if v.ValidFrom != nil {
		fallback = *v.ValidFrom
	}
	if fallback.After(at) {
		return "upcoming"
	}
	return ""
}
