// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func TestDevicesRegisterAndRemove(t *testing.T) {
	e := setup(t)
	agent := newAgent(t)
	if err := e.st.CreateIdentity(context.Background(), agent.id, nil, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	scope := store.CoordinationScopeKey(uuid.Nil, nil, agent.id)
	tokens := func() []string {
		ts, err := e.st.PushTokens(context.Background(), scope)
		if err != nil {
			t.Fatal(err)
		}
		return ts
	}

	code, b := e.do(&agent, "v2", "POST", "/devices", j(map[string]any{"token": "phone-1", "platform": "windows"}), nil)
	e.must(400, code, b, "unknown platform")
	code, b = e.do(&agent, "v2", "POST", "/devices", j(map[string]any{"token": "phone-1", "platform": "ios"}), nil)
	e.must(204, code, b, "register")
	code, b = e.do(&agent, "v2", "POST", "/devices", j(map[string]any{"token": "phone-1", "platform": "ios"}), nil)
	e.must(204, code, b, "register again")
	if ts := tokens(); len(ts) != 1 || ts[0] != "phone-1" {
		t.Fatalf("tokens = %v, want [phone-1]", ts)
	}
	code, b = e.do(&agent, "v2", "DELETE", "/devices", j(map[string]any{"token": "phone-1"}), nil)
	e.must(204, code, b, "remove")
	if ts := tokens(); len(ts) != 0 {
		t.Fatalf("tokens after remove = %v", ts)
	}
	// Adding or removing a phone is audited, without the push token.
	var registered, unregistered, leaked int
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT
		count(*) FILTER (WHERE action = 'device.push.register' AND after->>'platform' = 'ios'),
		count(*) FILTER (WHERE action = 'device.push.unregister'),
		count(*) FILTER (WHERE concat(resource_id, before::text, after::text, reason) LIKE '%phone-1%')
		FROM audit_log WHERE agent_id = $1`, agent.id).Scan(&registered, &unregistered, &leaked); err != nil {
		t.Fatal(err)
	}
	if registered != 2 || unregistered != 1 || leaked != 0 {
		t.Fatalf("audit register=%d unregister=%d token leaks=%d, want 2, 1, 0", registered, unregistered, leaked)
	}
}
