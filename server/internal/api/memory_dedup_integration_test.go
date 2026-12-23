package api_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/memrohq/memro/server/internal/api"
)

func TestMemoryDuplicateIsReusedBeforeSoftCap(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.Config.MemorySoftCap = 1 })
	a := newAgent(t)
	e.register(a)
	content := "Memro keeps one durable memory for each project decision."
	first := e.remember(a, content, "semantic")
	duplicate := e.remember(a, "  MEMRO keeps one durable memory for each project decision!  ", "semantic")
	if duplicate != first {
		t.Fatalf("duplicate id = %s, want existing id %s", duplicate, first)
	}
	if count, err := e.st.CountMemories(t.Context(), a.id); err != nil || count != 1 {
		t.Fatalf("memory count = %d, err=%v; want 1", count, err)
	}

	code, body := e.do(&a, "v2", "POST", "/memory", j(map[string]any{
		"content": "A separate project fact that is not a duplicate.", "memory_type": "semantic",
	}), nil)
	if code != 403 || string(body) != "Memory soft cap reached (1/agent). Remove an old memory or ask the account owner to raise the limit." {
		t.Fatalf("cap response = %d %q", code, body)
	}
}

func TestMemoryNearDuplicateUsesSameProjectAndAgentScope(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.Config.MemorySoftCap = 1 })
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
	near := create(a, project, "Our billing service uses PostgreSQL with pgvector for durable memory retrieval and keeps one shared record for each lasting decisions.")
	if near != first {
		t.Fatalf("near duplicate id = %s, want existing id %s", near, first)
	}
	code, body := e.do(&a, "v2", "POST", "/memory", j(map[string]any{
		"content": content, "memory_type": "semantic", "project_id": "github.com/acme/other",
	}), nil)
	if code != 403 || !strings.Contains(string(body), "Memory soft cap reached") {
		t.Fatalf("different project should count separately and hit cap: %d %s", code, body)
	}

	other := newAgent(t)
	e.register(other)
	otherAgent := create(other, project, content)
	if otherAgent == first {
		t.Fatal("same content from a different agent was merged")
	}
	if count, err := e.st.CountMemories(t.Context(), a.id); err != nil || count != 1 {
		t.Fatalf("first agent memory count = %d, err=%v; want 1", count, err)
	}
	if count, err := e.st.CountMemories(t.Context(), other.id); err != nil || count != 1 {
		t.Fatalf("second agent memory count = %d, err=%v; want 1", count, err)
	}
}
