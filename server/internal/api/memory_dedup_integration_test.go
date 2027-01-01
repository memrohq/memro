// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/memrohq/memro/server/internal/api"
	"github.com/memrohq/memro/server/internal/domain"
)

func TestMemoryDuplicateIsReusedBeforeSoftCap(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.Config.MemorySoftCap = 1 })
	a := newAgent(t)
	e.register(a)
	content := "Memro keeps one durable memory for each project decision."
	first := e.remember(a, content, "semantic")
	code, body := e.do(&a, "v2", "POST", "/memory", j(map[string]any{
		"content": "  MEMRO keeps one durable memory for each project decision!  ", "memory_type": "semantic",
	}), nil)
	if code != 200 {
		t.Fatalf("duplicate save = %d %s", code, body)
	}
	var duplicate struct {
		ID           string `json:"id"`
		Deduplicated bool   `json:"deduplicated"`
	}
	if err := json.Unmarshal(body, &duplicate); err != nil {
		t.Fatal(err)
	}
	if duplicate.ID != first || !duplicate.Deduplicated {
		t.Fatalf("duplicate response = %+v, want id %s and deduplicated=true", duplicate, first)
	}
	if count, err := e.st.CountMemories(t.Context(), a.id, domain.DefaultTenantID); err != nil || count != 1 {
		t.Fatalf("memory count = %d, err=%v; want 1", count, err)
	}

	code, body = e.do(&a, "v2", "POST", "/memory", j(map[string]any{
		"content": "A separate project fact that is not a duplicate.", "memory_type": "semantic",
	}), nil)
	if code != 403 || string(body) != "Memory soft cap reached (1/agent). Remove an old memory or ask the account owner to raise the limit." {
		t.Fatalf("cap response = %d %q", code, body)
	}
}

func TestMemoryOnlyExactNormalizedDuplicatesUseSameProjectAndAgentScope(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.Config.MemorySoftCap = 10 })
	a := newAgent(t)
	e.register(a)
	project := "github.com/acme/app"
	content := "Our billing service uses PostgreSQL with pgvector for durable memory retrieval and keeps one shared record for each lasting decision."
	create := func(agent agent, projectID, text string) string {
		t.Helper()
		code, body := e.do(&agent, "v2", "POST", "/memory", j(map[string]any{
			"content": text, "memory_type": "semantic", "project_id": projectID,
		}), nil)
		if code != 200 {
			t.Fatalf("save scoped memory: %d %s", code, body)
		}
		var memory struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(body, &memory); err != nil {
			t.Fatal(err)
		}
		return memory.ID
	}
	first := create(a, project, content)
	if exact := create(a, project, " OUR BILLING service uses PostgreSQL, with pgvector for durable memory retrieval and keeps one shared record for each lasting decision! "); exact != first {
		t.Fatalf("normalized duplicate id = %s, want existing id %s", exact, first)
	}
	negation := create(a, project, "Never deploy the billing service on Tuesdays because releases need a quiet weekday for safe validation and rollback.")
	correction := create(a, project, "Always deploy the billing service on Tuesdays because releases need a quiet weekday for safe validation and rollback.")
	if negation == correction {
		t.Fatal("memories that differ by negation were merged")
	}
	numbered := create(a, project, "The billing service daily spending limit is 1000 units because this amount protects the monthly allocation.")
	differentNumber := create(a, project, "The billing service daily spending limit is 5000 units because this amount protects the monthly allocation.")
	if numbered == differentNumber {
		t.Fatal("memories that differ only in a number were merged")
	}
	code, body := e.do(&a, "v2", "POST", "/memory", j(map[string]any{
		"content": content, "memory_type": "semantic", "project_id": "github.com/acme/other",
	}), nil)
	if code != 200 {
		t.Fatalf("different project should store a separate memory: %d %s", code, body)
	}

	other := newAgent(t)
	e.register(other)
	otherAgent := create(other, project, content)
	if otherAgent == first {
		t.Fatal("same content from a different agent was merged")
	}
	if count, err := e.st.CountMemories(t.Context(), a.id, domain.DefaultTenantID); err != nil || count != 6 {
		t.Fatalf("first agent memory count = %d, err=%v; want 6", count, err)
	}
	if count, err := e.st.CountMemories(t.Context(), other.id, domain.DefaultTenantID); err != nil || count != 1 {
		t.Fatalf("second agent memory count = %d, err=%v; want 1", count, err)
	}
}
