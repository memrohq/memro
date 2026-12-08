package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func TestMeDigestCountsOnlyTheSignedInUsersScope(t *testing.T) {
	e := setup(t)
	a, session := e.dashboardSession(fmt.Sprintf("digest-%d@example.com", time.Now().UnixNano()))
	other, _ := e.dashboardSession(fmt.Sprintf("digest-other-%d@example.com", time.Now().UnixNano()))
	e.remember(a, "The deploy decision is to keep the cache warm.", "semantic")
	e.remember(other, "Foreign tenant decision.", "semantic")
	var id uuid.UUID
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT id FROM memories WHERE agent_id = $1 AND content = $2`, a.id,
		"The deploy decision is to keep the cache warm.").Scan(&id); err != nil {
		t.Fatal(err)
	}
	userID := mustUserID(t, e, a.id)
	scope := store.CoordinationScopeKey(uuid.Nil, &userID, a.id)
	if err := e.st.AddMemoryRecalls(context.Background(), scope, a.id, []uuid.UUID{id, id}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := e.st.AddCoordinationEvents(context.Background(), scope, a.id,
		[]store.CoordinationEvent{{Outcome: "deny"}, {Outcome: "waited"}, {Outcome: "git-deny"}}); err != nil {
		t.Fatal(err)
	}

	code, body := e.do(nil, "", "GET", "/me/digest?days=7", nil, bearer(session))
	e.must(200, code, body, "digest")
	var got map[string]any
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if got["overwrites_prevented"] != float64(2) || got["blocked_git_wipes"] != float64(1) || got["memories_recalled"] != float64(2) || got["new_memories_count"] != float64(1) {
		t.Fatalf("digest counts = %s", body)
	}
	if strings.Contains(string(body), "Foreign tenant") {
		t.Fatalf("digest leaked another user's memory: %s", body)
	}
}

func TestMeDigestRequiresSessionAndBoundsDays(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	code, body := e.do(&a, "v2", "GET", "/me/digest", nil, nil)
	e.must(403, code, body, "agent key cannot request a personal digest")
	_, session := e.dashboardSession(fmt.Sprintf("digest-bounds-%d@example.com", time.Now().UnixNano()))
	code, body = e.do(nil, "", "GET", "/me/digest?days=32", nil, bearer(session))
	e.must(400, code, body, "days bounds")
	code, body = e.do(nil, "", "GET", "/me/digest?days=7", nil, bearer(session))
	e.must(200, code, body, "empty digest")
	var digest map[string]any
	if err := json.Unmarshal(body, &digest); err != nil {
		t.Fatal(err)
	}
	if digest["has_activity"] != false {
		t.Fatalf("empty week was marked active: %s", body)
	}
}

func mustUserID(t *testing.T, e *env, agentID string) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT user_id FROM agent_identities WHERE id = $1`, agentID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}
