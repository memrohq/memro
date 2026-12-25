// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/domain"
)

func commandBearer(token string) map[string]string {
	return map[string]string{"Authorization": "Bearer " + token}
}

func TestRemoteCommandTeamRolesRequireManagedRunOptIn(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	ownerAgent, _ := e.dashboardSession(owner.email)
	memberAgent, _ := e.dashboardSession(member.email)
	if err := e.st.SetTeamSharing(context.Background(), team, domain.TeamScope{ID: team, Mode: "projects", Projects: []string{"project-repo"}}); err != nil {
		t.Fatal(err)
	}
	const machine = "machine-team"
	ownerRun := map[string]any{"state": "working", "agent_id": ownerAgent.id, "owner_id": owner.user.String(), "run_id": "run-owner",
		"session_id": "owner-session", "generation": "owner-g1", "team_control": true, "project_id": "project-repo"}
	memberRun := map[string]any{"state": "working", "agent_id": memberAgent.id, "owner_id": member.user.String(), "run_id": "run-member",
		"session_id": "member-session", "generation": "member-g1", "team_control": false, "project_id": "project-repo"}
	syncRuns := func() {
		code, body := e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{
			"machine_id": machine,
			"leases": []map[string]any{
				{"resource": "agents/owner-session", "session": "owner-session", "repo_id": "project-repo", "status": ownerRun},
				{"resource": "agents/member-session", "session": "member-session", "repo_id": "project-repo", "status": memberRun},
			},
		}), commandBearer(owner.key))
		e.must(200, code, body, "sync team runs")
	}
	syncRuns()
	post := func(session string, req map[string]any) (int, []byte) {
		return e.do(nil, "", "POST", "/coordination/commands", j(req), map[string]string{
			"Authorization": "Bearer " + session, "X-Team-Id": team.String(),
		})
	}
	command := func(id, run, agentID, session, generation string) map[string]any {
		return map[string]any{"command_id": id, "machine_id": machine, "run_id": run, "agent_id": agentID,
			"session_id": session, "generation": generation, "action": "prompt", "text": "continue", "expires_at": time.Now().Add(time.Minute).UnixMilli()}
	}
	code, body := post(member.session, command(uuid.NewString(), "run-owner", ownerAgent.id, "owner-session", "owner-g1"))
	e.must(403, code, body, "member cannot prompt a teammate run")
	code, body = post(owner.session, command(uuid.NewString(), "run-member", memberAgent.id, "member-session", "member-g1"))
	e.must(403, code, body, "operator cannot prompt before team opt-in")
	memberRun["team_control"] = true
	syncRuns()
	code, body = post(owner.session, command(uuid.NewString(), "run-member", memberAgent.id, "member-session", "member-g1"))
	e.must(200, code, body, "operator can prompt opted-in run in shared project")
}

func TestRemoteCommandQueueLifecycleAndMachineSignature(t *testing.T) {
	e := setup(t)
	email := uniqueEmail("remote-command")
	person, session := e.dashboardSession(email)
	key := e.createKey(session)
	otherKey := e.createKey(session)
	user, err := e.st.GetUserByEmail(context.Background(), email, uuid.Nil)
	if err != nil || user == nil {
		t.Fatalf("load command owner: %v", err)
	}
	const machine, run, runSession, generation = "machine-mac", "run-1", "claude-window", "generation-1"
	status := map[string]any{"state": "working", "agent_id": person.id, "owner_id": user.ID.String(), "run_id": run,
		"session_id": runSession, "generation": generation, "team_control": true, "project_id": "project-one"}
	code, body := e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": machine,
		"leases":     []map[string]any{{"resource": "agents/" + runSession, "session": runSession, "repo_id": "project-one", "status": status}},
	}), commandBearer(key))
	e.must(200, code, body, "register machine presence")
	commandID := uuid.NewString()
	expiresAt := time.Now().Add(2 * time.Minute).UnixMilli()
	request := map[string]any{"command_id": commandID, "machine_id": machine, "run_id": run, "agent_id": person.id,
		"session_id": runSession, "generation": generation, "action": "prompt", "text": "please review <review>\u2028", "expires_at": expiresAt}
	code, body = e.do(nil, "", "POST", "/coordination/commands", j(request), commandBearer(session))
	e.must(200, code, body, "queue signed-in prompt")
	createdResponse := string(body)
	code, duplicate := e.do(nil, "", "POST", "/coordination/commands", j(request), commandBearer(session))
	e.must(200, code, duplicate, "idempotent command retry")
	if string(duplicate) != createdResponse {
		t.Fatalf("idempotent retry changed response: first=%s retry=%s", createdResponse, duplicate)
	}
	changed := map[string]any{}
	for k, v := range request {
		changed[k] = v
	}
	changed["text"] = "different payload"
	code, body = e.do(nil, "", "POST", "/coordination/commands", j(changed), commandBearer(session))
	e.must(409, code, body, "reject command ID payload reuse")

	// The machine's sync tells its coordinator when to start the runner.
	queued := func(m string) bool {
		t.Helper()
		code, body := e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{
			"machine_id": m,
			"leases":     []map[string]any{{"resource": "agents/" + runSession, "session": runSession, "repo_id": "project-one", "status": status}},
		}), commandBearer(key))
		e.must(200, code, body, "sync")
		var answer struct {
			CommandsQueued bool `json:"commands_queued"`
		}
		if err := json.Unmarshal(body, &answer); err != nil {
			t.Fatal(err)
		}
		return answer.CommandsQueued
	}
	if !queued(machine) || queued("another-machine") {
		t.Fatal("only the target machine should hear about the queued command")
	}
	code, body = e.do(nil, "", "GET", "/coordination/commands?machine_id="+machine, nil, commandBearer(key))
	e.must(200, code, body, "poll command")
	if queued(machine) {
		t.Fatal("a pulled command is still reported as queued")
	}
	var poll struct {
		Commands []map[string]any `json:"commands"`
	}
	if err := json.Unmarshal(body, &poll); err != nil || len(poll.Commands) != 1 {
		t.Fatalf("poll response = %s, err=%v", body, err)
	}
	command := poll.Commands[0]
	if command["command_id"] != commandID || command["machine_id"] != machine || command["text"] != "please review <review>\u2028" || command["expires_at"] != float64(expiresAt) {
		t.Fatalf("wire command does not match #309 client fields: %+v", command)
	}
	signature, _ := command["signature"].(string)
	delete(command, "signature")
	var canonicalBytes bytes.Buffer
	canonicalEncoder := json.NewEncoder(&canonicalBytes)
	canonicalEncoder.SetEscapeHTML(false)
	if err := canonicalEncoder.Encode(command); err != nil {
		t.Fatal(err)
	}
	canonical := bytes.TrimSuffix(canonicalBytes.Bytes(), []byte("\n"))
	canonical = bytes.ReplaceAll(canonical, []byte(`\u2028`), []byte("\u2028"))
	canonical = bytes.ReplaceAll(canonical, []byte(`\u2029`), []byte("\u2029"))
	mac := hmac.New(sha256.New, []byte(key))
	_, _ = mac.Write(canonical)
	if signature != hex.EncodeToString(mac.Sum(nil)) {
		t.Fatalf("HMAC signature does not match canonical command: got %q, canonical=%s", signature, canonical)
	}
	code, body = e.do(nil, "", "GET", "/coordination/commands?machine_id="+machine, nil, commandBearer(otherKey))
	e.must(403, code, body, "another API key cannot impersonate the registered machine")
	receipt := map[string]any{"command_id": commandID, "status": "applied", "reason": "runner accepted prompt"}
	code, body = e.do(nil, "", "POST", "/coordination/commands/receipt", j(receipt), commandBearer(key))
	e.must(200, code, body, "record runner receipt")
	code, repeat := e.do(nil, "", "POST", "/coordination/commands/receipt", j(receipt), commandBearer(key))
	e.must(200, code, repeat, "repeat runner receipt")
	if !json.Valid(repeat) || !strings.Contains(string(repeat), `"status":"done"`) {
		t.Fatalf("applied receipt should be done and idempotent: %s", repeat)
	}
	code, body = e.do(nil, "", "GET", "/coordination/commands?machine_id="+machine, nil, commandBearer(key))
	e.must(200, code, body, "poll after receipt")
	poll.Commands = nil
	if err := json.Unmarshal(body, &poll); err != nil || len(poll.Commands) != 0 {
		t.Fatalf("terminal command was returned again: %s", body)
	}
	var auditCount int
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM audit_log WHERE resource_id=$1 AND action LIKE 'coordination.command.%'`, commandID).Scan(&auditCount); err != nil {
		t.Fatal(err)
	}
	if auditCount != 3 {
		t.Fatalf("want queued, delivered and done audit transitions, got %d", auditCount)
	}
	var leaked int
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM audit_log WHERE resource_id=$1 AND after::text LIKE '%please review%'`, commandID).Scan(&leaked); err != nil {
		t.Fatal(err)
	}
	if leaked != 0 {
		t.Fatal("audit log stored the prompt body")
	}

	staleID := uuid.NewString()
	request["command_id"] = staleID
	request["text"] = "must not reach a replacement run"
	code, body = e.do(nil, "", "POST", "/coordination/commands", j(request), commandBearer(session))
	e.must(200, code, body, "queue command before run replacement")
	status["generation"] = "generation-2"
	code, body = e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{
		"machine_id": machine, "leases": []map[string]any{{"resource": "agents/" + runSession, "session": runSession, "repo_id": "project-one", "status": status}},
	}), commandBearer(key))
	e.must(200, code, body, "sync replacement generation")
	code, body = e.do(nil, "", "GET", "/coordination/commands?machine_id="+machine, nil, commandBearer(key))
	e.must(200, code, body, "poll after run replacement")
	poll.Commands = nil
	if err := json.Unmarshal(body, &poll); err != nil || len(poll.Commands) != 0 {
		t.Fatalf("stale-generation command was delivered: %s", body)
	}
	var staleState string
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT status FROM coordination_commands WHERE command_id=$1`, staleID).Scan(&staleState); err != nil || staleState != "rejected" {
		t.Fatalf("stale-generation command state=%q, err=%v", staleState, err)
	}

	expiredID := uuid.NewString()
	request["command_id"], request["generation"] = expiredID, "generation-2"
	request["expires_at"] = time.Now().Add(2 * time.Minute).UnixMilli()
	code, body = e.do(nil, "", "POST", "/coordination/commands", j(request), commandBearer(session))
	e.must(200, code, body, "queue expiring command")
	if _, err := e.st.Pool.Exec(context.Background(), `UPDATE coordination_commands SET expires_at=NOW()-INTERVAL '1 second' WHERE command_id=$1`, expiredID); err != nil {
		t.Fatal(err)
	}
	code, body = e.do(nil, "", "GET", "/coordination/commands?machine_id="+machine, nil, commandBearer(key))
	e.must(200, code, body, "poll expired command")
	poll.Commands = nil
	if err := json.Unmarshal(body, &poll); err != nil || len(poll.Commands) != 0 {
		t.Fatalf("expired command was delivered: %s", body)
	}
	var expiredState string
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT status FROM coordination_commands WHERE command_id=$1`, expiredID).Scan(&expiredState); err != nil || expiredState != "expired" {
		t.Fatalf("expired command state=%q, err=%v", expiredState, err)
	}
}

func TestFreshMachineRunnerBindingCannotBeReplaced(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("runner-binding"))
	firstKey, secondKey := e.createKey(session), e.createKey(session)
	firstAgent, firstID, _, _, err := e.st.AgentForAPIKey(context.Background(), auth.HashToken(firstKey))
	if err != nil || firstAgent == nil {
		t.Fatalf("first runner key: agent=%v err=%v", firstAgent, err)
	}
	secondAgent, secondID, _, _, err := e.st.AgentForAPIKey(context.Background(), auth.HashToken(secondKey))
	if err != nil || secondAgent == nil {
		t.Fatalf("second runner key: agent=%v err=%v", secondAgent, err)
	}
	const scope, machine = "team:test-binding", "machine-a"
	if err := e.st.BindMachineRunner(context.Background(), scope, machine, firstAgent.ID, firstID); err != nil {
		t.Fatal(err)
	}
	if err := e.st.BindMachineRunner(context.Background(), scope, machine, secondAgent.ID, secondID); err == nil {
		t.Fatal("fresh runner binding was replaced by another API key")
	}
	agentID, keyID, found, err := e.st.MachineSyncAgent(context.Background(), scope, machine)
	if err != nil || !found || agentID != firstAgent.ID || keyID != firstID.String() {
		t.Fatalf("binding after rejected replacement = (%q, %q, %v, %v)", agentID, keyID, found, err)
	}
	if err := e.st.BindMachineRunner(context.Background(), scope, machine, firstAgent.ID, firstID); err != nil {
		t.Fatalf("same runner could not refresh its binding: %v", err)
	}
	if _, err := e.st.Pool.Exec(context.Background(), `UPDATE coordination_machine_command_keys SET updated_at=NOW()-interval '2 hours' WHERE scope_key=$1 AND machine_id=$2`, scope, machine); err != nil {
		t.Fatal(err)
	}
	if err := e.st.BindMachineRunner(context.Background(), scope, machine, secondAgent.ID, secondID); err != nil {
		t.Fatalf("stale runner binding could not be replaced: %v", err)
	}
}

func TestRunnerBindingConflictDoesNotBlockPresenceSync(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("sync-runner-binding"))
	firstKey, secondKey := e.createKey(session), e.createKey(session)
	const machine = "machine-reconnect"
	sync := func(key, runSession string) {
		t.Helper()
		status := map[string]any{"state": "working", "agent_id": "sync-runner", "repo": "memro", "branch": runSession}
		code, body := e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{
			"machine_id": machine,
			"leases":     []map[string]any{{"resource": "agents/" + runSession, "session": runSession, "repo_id": "memro", "status": status}},
		}), commandBearer(key))
		e.must(200, code, body, "sync presence with runner key")
	}
	sync(firstKey, "first-session")
	sync(secondKey, "second-session")
	var present bool
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT EXISTS (
		SELECT 1 FROM coordination_presence WHERE machine_id=$1 AND session=$2 AND resource=$3
	)`, machine, "second-session", "agents/second-session").Scan(&present); err != nil {
		t.Fatal(err)
	}
	if !present {
		t.Fatal("runner binding conflict prevented the new presence row from syncing")
	}
}
