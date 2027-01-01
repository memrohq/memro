// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/domain"
)

func TestMemoryDateInputs(t *testing.T) {
	var in createMemoryRequest
	if err := json.Unmarshal([]byte(`{"content":"Arrived yesterday","document_date":"2023-12-01T10:00:00+05:30","fact_status":"planned"}`), &in); err != nil {
		t.Fatal(err)
	}
	m := domain.Memory{Content: in.Content, DocumentDate: time.Now()}
	if err := in.memoryDates.apply(&m, nil); err != nil {
		t.Fatal(err)
	}
	if m.EventDate == nil || m.EventDate.Format(time.RFC3339) != "2023-11-30T04:30:00Z" || m.FactStatus != "planned" {
		t.Fatalf("late import: %+v", m)
	}
	var edit memoryDates
	if err := json.Unmarshal([]byte(`{"event_date":null,"fact_status":"confirmed"}`), &edit); err != nil {
		t.Fatal(err)
	}
	updated := domain.Memory{Content: "Fixed"}
	if err := edit.apply(&updated, &m); err != nil {
		t.Fatal(err)
	}
	if updated.EventDate != nil || updated.FactStatus != "confirmed" || !updated.DocumentDate.Equal(m.DocumentDate) {
		t.Fatalf("edit: %+v", updated)
	}
}

func TestMemoryDateLiveRelativeDayIsStable(t *testing.T) {
	for _, tc := range []struct{ saved, want string }{
		{"2026-04-10T08:30:00Z", "2026-04-09T00:00:00Z"},
		{"2026-04-10T19:45:00Z", "2026-04-09T00:00:00Z"},
		{"2026-04-11T00:00:01Z", "2026-04-10T00:00:00Z"},
	} {
		anchor, err := time.Parse(time.RFC3339, tc.saved)
		if err != nil {
			t.Fatal(err)
		}
		m := domain.Memory{Content: "The kiln was calibrated yesterday.", DocumentDate: anchor}
		if err := (memoryDates{}).apply(&m, nil); err != nil {
			t.Fatal(err)
		}
		if m.EventDate == nil || m.EventDate.Format(time.RFC3339) != tc.want || !m.DocumentDate.Equal(anchor) {
			t.Errorf("saved %s: got %v anchored at %v, want %s", tc.saved, m.EventDate, m.DocumentDate, tc.want)
		}
	}
}
