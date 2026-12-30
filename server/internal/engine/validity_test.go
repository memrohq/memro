// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/domain"
)

func TestExplicitValidityBeatsEventAndDoesNotActivatePlans(t *testing.T) {
	onset := time.Date(2025, 11, 2, 1, 30, 0, 0, time.FixedZone("offset", -4*60*60))
	end := onset.Add(time.Hour)
	at := onset.UTC()
	early, late := at.Add(-time.Hour).Format(time.RFC3339), end.Add(time.Hour).Format(time.RFC3339)
	for _, tc := range []struct {
		at             time.Time
		status, reason string
	}{
		{at.Add(-time.Microsecond), "", "upcoming"},
		{at, "confirmed", ""},
		{end.Add(-time.Microsecond), "", ""},
		{end, "confirmed", "expired"},
		{at, "planned", "planned"},
		{at, "cancelled", "cancelled"},
	} {
		rows := []domain.SearchResult{
			{MemoryID: "a", Content: "The billing contact is Ana.", EventDate: &early},
			{MemoryID: "b", Content: "The billing contact is Marco.", EventDate: &late, Validity: domain.Validity{ValidFrom: &onset, ValidUntil: &end, FactStatus: tc.status}},
		}
		if !resolveAt(tc.at, rows, nil) {
			t.Fatal("time-dependent selection would be cached")
		}
		if rows[1].InactiveReason != tc.reason || rows[0].IsSuperseded != (tc.reason == "") {
			t.Fatalf("%+v: %+v", tc, rows)
		}
	}
}

func TestExplicitTimeScopeWinsOverIntent(t *testing.T) {
	now := time.Now()
	prior := now.Add(-time.Hour)
	for _, q := range []domain.SearchQuery{
		{Query: "what do you know about the farm"},
		{Query: "current route", AllTimes: true},
		{Query: "current route", FactStatus: "planned"},
		{Query: "previous route and current route"},
	} {
		if atSearchTime(q, now).ValidAt != nil {
			t.Errorf("unwanted present-day filter: %+v", q)
		}
	}
	q := domain.SearchQuery{Query: "current route", ValidAt: &prior}
	if got := atSearchTime(q, now).ValidAt; got == nil || !got.Equal(prior) {
		t.Fatal("overrode explicit time")
	}
}

func TestPastDateIntent(t *testing.T) {
	now := time.Now()
	for _, query := range []string{"What was true on 2025-01-31 about quartz?", "Quartz as of 2025-01-31"} {
		q := atSearchTime(domain.SearchQuery{Query: query}, now)
		if q.ValidAt == nil || q.ValidAt.UTC().Format(time.RFC3339Nano) != "2025-01-31T23:59:59.999999Z" {
			t.Fatalf("%s: %v", query, q.ValidAt)
		}
	}
	for _, q := range []domain.SearchQuery{{Query: "build on 2025-01-31"}, {Query: "as of 2025-02-30"}, {Query: "as of 2025-01-31", AllTimes: true}, {Query: "as of 2025-01-31", FactStatus: "planned"}} {
		if atSearchTime(q, now).ValidAt != nil {
			t.Fatalf("unexpected filter: %+v", q)
		}
	}
}
