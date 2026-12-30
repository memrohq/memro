// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

func TestMemoryProvenance(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	conversation := uuid.NewString()
	code, b := e.do(&a, "v2", "POST", "/memory", j(map[string]any{"content": "The index uses cosine distance", "session_id": conversation, "metadata": map[string]string{"agent_session": "codex:abc12345"}}), nil)
	e.must(200, code, b, "remember")
	code, b = e.do(&a, "v2", "GET", "/search?mode=keyword&query=cosine&context_mode=session", nil, nil)
	e.must(200, code, b, "recall")
	var got domain.SearchResponse
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Results) != 1 || got.Results[0].SavedBy != "codex:abc12345" || got.Results[0].SessionID == nil || *got.Results[0].SessionID != conversation || len(got.Contexts) != 1 || got.Contexts[0].Items[0].SavedBy != "codex:abc12345" {
		t.Fatalf("missing origin: %s", b)
	}
}

func TestProvenanceWithoutExplicitConversation(t *testing.T) {
	e := setup(t)
	bearer := func(key string) map[string]string { return map[string]string{"Authorization": "Bearer " + key} }
	key := e.personalKey(e.person(""))
	code, b := e.do(nil, "", "POST", "/agent-tokens", j(map[string]string{"tool": "codex", "launcher": "dock", "workspace": "api", "repo": "memro"}), bearer(key))
	e.must(201, code, b, "issue")
	var issued struct{ Token, Session string }
	if err := json.Unmarshal(b, &issued); err != nil {
		t.Fatal(err)
	}
	code, b = e.do(nil, "", "POST", "/memory", j(map[string]string{"content": "The worker runs on Linux"}), bearer(issued.Token))
	e.must(200, code, b, "worker save")
	var m domain.Memory
	if err := json.Unmarshal(b, &m); err != nil || m.SavedBy == "" || m.SavedBy != issued.Session {
		t.Fatalf("token origin %s", b)
	}
	a := newAgent(t)
	e.register(a)
	id := e.remember(a, "The deploy window starts on Monday", "semantic")
	label := "codex:1234abcd"
	code, b = e.do(&a, "v2", "PUT", "/memory/"+id, j(map[string]string{"content": "The deploy window starts on Friday"}), map[string]string{"X-Session-Id": label})
	e.must(200, code, b, "edit")
	var out struct{ Memory domain.Memory }
	if err := json.Unmarshal(b, &out); err != nil || out.Memory.SavedBy != label || out.Memory.SessionID == nil || *out.Memory.SessionID != uuid.NewSHA1(uuid.NameSpaceURL, []byte("memro/session/"+label)) {
		t.Fatalf("edit origin %s", b)
	}
}
