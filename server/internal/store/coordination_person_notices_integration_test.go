// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestPersonConflictNoticesReachBothOwnersOnce(t *testing.T) {
	s := New(testdb.Pool(t))
	ctx := context.Background()
	tenant := uuid.New()
	userA, userB := uuid.New(), uuid.New()
	if _, err := s.Pool.Exec(ctx, `INSERT INTO tenants(id,name) VALUES($1,$2)`, tenant, "person conflict notices"); err != nil {
		t.Fatal(err)
	}
	agentA, agentB := "notice-agent-a-"+uuid.NewString(), "notice-agent-b-"+uuid.NewString()
	for _, item := range []struct {
		id    uuid.UUID
		email string
		agent string
	}{{userA, "alice@example.test", agentA}, {userB, "bob@example.test", agentB}} {
		if _, err := s.Pool.Exec(ctx, `INSERT INTO users(id,email,tenant_id) VALUES($1,$2,$3)`, item.id, item.email, tenant); err != nil {
			t.Fatal(err)
		}
		if err := s.CreateIdentity(ctx, item.agent, &item.id, tenant); err != nil {
			t.Fatal(err)
		}
	}
	scope := "team:" + tenant.String()
	rows := func(session string) []Presence {
		return []Presence{{Session: session, Resource: "agents/" + session, Since: time.Now()}}
	}
	if err := s.ReplacePresence(ctx, scope, "machine-a", rows("codex:alice"), &userA); err != nil {
		t.Fatal(err)
	}
	if err := s.ReplacePresence(ctx, scope, "machine-b", rows("claude-code:bob"), &userB); err != nil {
		t.Fatal(err)
	}

	message := "codex:alice on mac, branch feature/auth, is also changing server/auth.go. Coordinate: one of you should rebase on the other, or split the work."
	if sent, err := s.NotifyConflictPair(ctx, scope, agentA, "codex:alice", "claude-code:bob", "server/auth.go", "codex", message); err != nil || !sent {
		t.Fatalf("notify pair = %v, %v", sent, err)
	}
	if sent, err := s.NotifyConflictPair(ctx, scope, agentB, "claude-code:bob", "codex:alice", "server/auth.go", "claude-code", message); err != nil || sent {
		t.Fatalf("reverse notice = %v, %v; duplicate must be suppressed", sent, err)
	}

	for _, item := range []struct {
		user, other     uuid.UUID
		person, session string
	}{{userA, userB, "bob@example.test", "codex:alice"}, {userB, userA, "alice@example.test", "claude-code:bob"}} {
		notices, err := s.CoordinationPersonConflictNotices(ctx, scope, item.user, 100)
		if err != nil || len(notices) != 1 {
			t.Fatalf("person %s notices = %+v, %v; want one", item.person, notices, err)
		}
		n := notices[0]
		if n.OtherPerson != item.person || n.Session != item.session || n.Resource != "server/auth.go" ||
			!strings.Contains(n.Message, item.person) || !strings.Contains(n.SuggestedOrder, "merge it first") || len(n.Suggestions) != 4 {
			t.Fatalf("person notice = %+v", n)
		}
	}

	// Two sessions owned by one person still notify agents, but do not create a
	// person-level notice for someone who is not involved.
	if err := s.ReplacePresence(ctx, scope, "machine-a2", rows("codex:alice-helper"), &userA); err != nil {
		t.Fatal(err)
	}
	if sent, err := s.NotifyConflictPair(ctx, scope, agentA, "codex:alice", "codex:alice-helper", "server/other.go", "codex", "unrelated pair"); err != nil || !sent {
		t.Fatalf("same-person agent notice = %v, %v", sent, err)
	}
	notices, err := s.CoordinationPersonConflictNotices(ctx, scope, userA, 100)
	if err != nil || len(notices) != 1 {
		t.Fatalf("same-person collision created a human notice: %+v, %v", notices, err)
	}
}
