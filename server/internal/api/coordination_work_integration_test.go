// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

func TestCoordinationWork(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	member := e.person("member", f.team)
	ctx := context.Background()
	scope := "team:" + f.team.String()
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := e.st.Pool.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	post := func(who teammate, route string, body any) {
		t.Helper()
		status, b := taskCall(e, who.key, "codex:work", "POST", "/coordination/"+route, body)
		e.must(200, status, b, route)
	}
	for i, notice := range []string{"merged https://github.com/org/memro/pull/45", "merged https://github.com/org/memro/pull/45", "opened https://github.com/org/memro/pull/46", "merged https://github.com/org/memro/pull/0"} {
		post(f.owner, "claim", map[string]any{"resource": fmt.Sprintf("inbox/memro-pr/pr%d", i), "intent": notice})
	}
	post(f.owner, "claim", map[string]any{"resource": "memro/private.go", "intent": "hold"})
	post(member, "check", map[string]any{"resource": "memro/private.go"})
	exec(`UPDATE coordination_leases SET heartbeat_at=NOW()-$2::interval WHERE scope_key=$1 AND resource='memro/private.go'`, scope, (store.LeaseHolderQuiet + time.Minute).String())
	post(member, "check", map[string]any{"resource": "memro/private.go"})
	post(member, "events", map[string]any{"events": []map[string]string{
		{"session": "codex:work", "outcome": "push-overlap-warned", "resource": "other/file"},
		{"session": "codex:work", "outcome": "overlap-resolved", "resource": "other/file"},
	}})
	// The previous period has one completed task, even if it was touched today.
	task := strings.TrimPrefix(f.path, "/coordination/tasks/")
	exec(`UPDATE coordination_tasks SET state='completed',result='{"commit":"123"}',updated_at=now() WHERE id=$1`, task)
	exec(`INSERT INTO coordination_task_events(id,task_id,scope_key,who,event_type,actor,from_state,to_state,occurred_at)
  SELECT gen_random_uuid()::text,$1,$2,'worker','state_changed',jsonb_build_object('kind','agent','user_id',$3::text),'landing','completed',now()-interval '8 days' FROM generate_series(1,2)`, task, scope, f.owner.user.String())
	exec(`INSERT INTO coordination_events(scope_key,agent_id,session,outcome,resource)
  SELECT $1,'unknown','sess','deny','other/file' FROM generate_series(1,2001)`, scope)
	exec(`INSERT INTO coordination_events(scope_key,agent_id,session,outcome,created_at)
 VALUES ($1,'unknown','sess','block_stale',now()),($1,'unknown','sess','deny',now()-interval '15 days'),('another-team','unknown','sess','deny',now())`, scope)
	const url = "/coordination/health?view=work&days=7"
	otherTeam, otherOwner := e.newTeam()
	status, b := humanTaskCall(e, otherOwner.session, otherTeam, "GET", url, nil)
	e.must(200, status, b, "empty team")
	var empty struct{ Rows []store.TeamWorkDay }
	if err := json.Unmarshal(b, &empty); err != nil || empty.Rows == nil || len(empty.Rows) != 0 {
		t.Fatalf("empty team should have an empty array: %s", b)
	}
	status, b = humanTaskCall(e, otherOwner.session, f.team, "GET", url, nil)
	e.must(403, status, b, "nonmember")
	status, b = humanTaskCall(e, member.session, f.team, "GET", url, nil)
	e.must(200, status, b, "work")
	var got struct {
		Start string
		Rows  []store.TeamWorkDay
	}
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if got.Start == "" || strings.Contains(string(b), "private.go") {
		t.Fatalf("bad metadata: %s", b)
	}
	var completed, merged, conflicts, blocks, premerge, stale, resolved int64
	for _, r := range got.Rows {
		completed += r.Completed
		merged += r.Merged
		conflicts += r.Conflicts
		blocks += r.Blocks
		premerge += r.Premerge
		stale += r.Stale
		resolved += r.Resolved
		if r.Completed > 0 && (r.Day >= got.Start || r.Landed != 1) ||
			r.Completed+r.Merged > 0 && (r.Person != f.owner.user.String() || r.Project != "memro") ||
			r.Premerge > 0 && (r.Person != member.user.String() || r.Project != "other") ||
			r.Blocks > 0 && !((r.Project == "memro" && r.Person == member.user.String()) || (r.Project == "" && r.Person == "")) {
			t.Fatalf("attribution: %s", b)
		}
	}
	if completed != 1 || merged != 1 || conflicts != 2002 || blocks != 3 || stale != 2 || premerge != 1 || resolved != 1 {
		t.Fatalf("counts: %s", b)
	}
}
