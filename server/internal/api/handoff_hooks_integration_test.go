// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//go:build handoff_e2e

package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Run with go test -tags handoff_e2e after npm ci in cli/. Each hook is a fresh
// process. Only the test server and each agent's own home survive between turns.
func TestHandoffThroughCLIAndHooks(t *testing.T) {
	t.Run("direct", func(t *testing.T) { testHandoff(t, false) })
	t.Run("two-coordinators", func(t *testing.T) { testHandoff(t, true) })
}

func testHandoff(t *testing.T, local bool) {
	e := setup(t)
	team, owner := e.newTeam()
	const lead = "claude-code:aaaa1111"
	const worker = "codex:bbbb2222"
	cli, err := filepath.Abs("../../../cli")
	if err != nil {
		t.Fatal(err)
	}
	homes := map[string]string{lead: t.TempDir(), worker: t.TempDir()}
	keys := map[string]string{lead: owner.key, worker: owner.key}
	if local {
		keys[worker] = e.person("member", team).key
	}
	for session, home := range homes {
		dir := filepath.Join(home, ".memro")
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "local.json"), j(map[string]any{"enabled": local, "machine_id": strings.Split(session, ":")[0] + "-machine"}), 0600); err != nil {
			t.Fatal(err)
		}
	}
	env := func(session string) []string {
		return []string{
			"PATH=" + os.Getenv("PATH"), "SystemRoot=" + os.Getenv("SystemRoot"),
			"HOME=" + homes[session], "USERPROFILE=" + homes[session], "MEMRO_HOME=" + homes[session],
			"MEMRO_API_URL=" + e.srv.URL, "MEMRO_API_KEY=" + keys[session], "MEMRO_DISABLE_AUTO_UPDATE=1", "MEMRO_KEYCHAIN=off",
		}
	}
	run := func(session, script string, input []byte, args ...string) []byte {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "node", append([]string{script}, args...)...)
		cmd.Dir = homes[session]
		cmd.Env = env(session)
		cmd.Stdin = bytes.NewReader(input)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		b, err := cmd.Output()
		if err != nil {
			t.Fatalf("%s %s: %v %s", script, session, err, strings.ReplaceAll(stderr.String(), keys[session], "[test key]"))
		}
		return b
	}
	// Exercise the actual installed entry point in each isolated home.
	const install = `import { pathToFileURL } from "node:url";
		const { installHookFiles } = await import(pathToFileURL(process.argv[1]));
		installHookFiles(process.argv[2]);`
	for session, home := range homes {
		run(session, "--input-type=module", nil, "-e", install, filepath.Join(cli, "src/clients.js"), filepath.Join(home, ".memro", "hooks"))
	}
	// Start each machine in its own process on an ephemeral port. Wait
	// for its first successful sync, including after a worker restart.
	start := func(session string) func() {
		t.Helper()
		const serve = `import { serve } from "./.memro/hooks/memro-local.mjs";
            const local = await serve({ port: 0 });
            process.stdin.on("end", () => local.close());
            process.stdin.resume();`
		machine := strings.Split(session, ":")[0] + "-machine"
		scope := "team:" + team.String()
		previous, seen, err := e.st.LastPresenceSync(t.Context(), scope, machine)
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("node", "--input-type=module", "-e", serve)
		cmd.Dir = homes[session]
		cmd.Env = env(session)
		in, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- cmd.Wait(); close(done) }()
		stopped := false
		stop := func() {
			if stopped {
				return
			}
			stopped = true
			in.Close()
			select {
			case err := <-done:
				if err != nil {
					t.Errorf("%s coordinator exit: %v", session, err)
				}
			case <-time.After(5 * time.Second):
				_ = cmd.Process.Kill()
				<-done
				t.Errorf("%s coordinator failed to exit", session)
			}
		}
		t.Cleanup(stop)
		deadline := time.After(15 * time.Second)
		for {
			select {
			case err := <-done:
				t.Fatalf("%s coordinator exited before sync: %v", session, err)
			case <-deadline:
				t.Fatalf("%s coordinator did not sync", session)
			case <-time.After(50 * time.Millisecond):
				last, found, err := e.st.LastPresenceSync(t.Context(), scope, machine)
				if err != nil {
					t.Fatal(err)
				}
				if found && (!seen || last.After(previous)) {
					return stop
				}
			}
		}
	}
	var stopWorker func()
	if local {
		start(lead)
		stopWorker = start(worker)
	}
	task := func(session string, args ...string) taskView {
		t.Helper()
		b := run(session, filepath.Join(cli, "bin/memro.js"), nil, append([]string{"task", "--from", session}, args...)...)
		var v taskView
		if err := json.Unmarshal(b, &v); err != nil || v.ID == "" {
			t.Fatalf("invalid task response %s", b)
		}
		return v
	}
	hook := func(session, event string) string {
		t.Helper()
		tool, id, _ := strings.Cut(session, ":")
		input := map[string]any{"session_id": id + "-1234-4321-9876-123456789012", "hook_event_name": event, "cwd": homes[session]}
		if event == "UserPromptSubmit" {
			input["prompt"] = "Check the handoff"
		}
		if event == "SessionStart" {
			input["source"] = "compact"
		}
		if event == "PreToolUse" {
			input["tool_name"] = "Read"
			input["tool_input"] = map[string]string{"file_path": "README.md"}
		}
		b := run(session, filepath.Join(homes[session], ".memro", "hooks", "memro-hook.mjs"), j(input), tool)
		if len(b) == 0 {
			return ""
		}
		var reply struct {
			SystemMessage      string
			HookSpecificOutput struct{ AdditionalContext string }
		}
		if err := json.Unmarshal(b, &reply); err != nil {
			t.Fatal(err)
		}
		if event == "Stop" {
			return reply.SystemMessage
		}
		return reply.HookSpecificOutput.AdditionalContext
	}
	expectOnce := func(session, needle string) {
		t.Helper()
		started := time.Now()
		if got := hook(session, "PreToolUse"); strings.Count(got, needle) != 1 {
			t.Fatalf("%s missing %q in %q", session, needle, got)
		}
		t.Logf("%s first hook delivered %q in %s", session, needle, time.Since(started).Round(time.Millisecond))
		if got := hook(session, "PreToolUse"); strings.Contains(got, needle) {
			t.Fatalf("%s repeated %q", session, needle)
		}
	}
	// Guard against a silent cloud fallback. Both installed hooks must put
	// an agent card on the team board through their own local coordinator.
	waitForCards := func(workerSince int64) {
		t.Helper()
		deadline := time.Now().Add(15 * time.Second)
		for {
			rows, err := e.st.FreshPresence(t.Context(), "team:"+team.String(), "")
			if err != nil {
				t.Fatal(err)
			}
			machines := map[string]string{}
			var workerEvent int64
			for _, row := range rows {
				if row.Resource == "agents/"+row.Session {
					machines[row.Session] = row.Machine
					if row.Session == worker && row.Machine == "codex-machine" {
						var status struct {
							EventAt int64 `json:"event_at_ms"`
						}
						if err := json.Unmarshal(row.Status, &status); err != nil {
							t.Fatal(err)
						}
						workerEvent = status.EventAt
					}
				}
			}
			if machines[lead] == "claude-code-machine" && workerEvent >= workerSince {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("missing fresh local agent presence: %v, worker event %d, need >= %d", machines, workerEvent, workerSince)
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
	if local {
		since := time.Now().UnixMilli()
		hook(lead, "UserPromptSubmit")
		hook(worker, "UserPromptSubmit")
		waitForCards(since)
	}
	// A direct assignment is picked up by the worker at the end of its turn.
	direct := task(lead, "add", "Check delivery", "--repo", "memro", "--base", "release", "--test", "npm test", "--brief", "Check inbox delivery", "--assign", worker)
	if direct.Assignee != worker {
		t.Fatalf("assigned %q", direct.Assignee)
	}
	var command string
	if err := e.st.Pool.QueryRow(t.Context(), "SELECT test_command FROM coordination_tasks WHERE id=$1", direct.ID).Scan(&command); err != nil || command != "npm test" || direct.Base != "release" {
		t.Fatalf("unexpected task settings %q %q: %v", direct.Base, command, err)
	}
	assigned := time.Now()
	if got := hook(worker, "Stop"); !strings.Contains(got, direct.ID) {
		t.Fatalf("worker missed assignment: %q, state %s", got, direct.State)
	}
	t.Logf("assignment delivered on first Stop in %s", time.Since(assigned).Round(time.Millisecond))
	task(worker, "done", direct.ID, "--pr", "https://github.com/memrohq/memro/pull/9", "--note", "Delivery checked")
	expectOnce(lead, direct.ID+" (Check delivery) is done")
	// The reviewed workflow uses the worker API for the attempt and CLI for feedback.
	review := task(lead, "add", "Rank local facts", "--repo", "memro", "--base", "main", "--brief", "Improve recall ranking", "--assign", worker, "--machine", "host-a", "--review", "agent")
	registerTaskWorker(e, keys[worker], "host-a", "hook-runner", 2)
	path := "/coordination/tasks/" + review.ID
	post := func(route string, body map[string]any) []byte {
		t.Helper()
		code, b := taskCall(e, keys[worker], worker, "POST", path+route, body)
		e.must(200, code, b, route)
		return b
	}
	var claimed taskView
	if err := json.Unmarshal(post("/claim", map[string]any{"machine": "host-a", "session": worker, "idempotency_key": "hooks-claim"}), &claimed); err != nil {
		t.Fatal(err)
	}
	if claimed.Attempt == nil {
		t.Fatal("claim did not start an attempt")
	}
	attempt := claimed.Attempt.AttemptID
	resume := func() {
		t.Helper()
		post("/transition", map[string]any{"to": "running", "attempt_id": attempt})
	}
	submit := func(commit string) {
		t.Helper()
		tests := map[string]any{"command": "go test ./...", "status": "passed", "exit_code": 0, "summary": "passed"}
		verification := map[string]any{"commit": commit, "base": "base123", "is_descendant": true, "diff_files": []string{"a.go"}, "tests": tests, "verified_by": "memrod@host-a", "at": "2026-12-22T04:22:00Z"}
		result := map[string]any{"branch": "codex/rank", "commit": commit, "tests": tests, "summary": "ready", "verification": verification}
		post("/transition", map[string]any{"to": "review_required", "attempt_id": attempt, "result": result})
		expectOnce(lead, review.ID+" (Rank local facts) is ready for review")
	}
	resume()
	// The fresh hook process has no MEMRO_TASK_ID. Its claimed task
	// should restore the lead's decision alongside the worker's own status.
	code, note := taskCall(e, owner.key, lead, "POST", "/coordination/working-memory", map[string]any{
		"key": review.ID, "lines": []map[string]string{{"kind": "decision", "text": "Keep exact matches first"}},
	})
	e.must(200, code, note, "record task decision")
	if got := hook(worker, "SessionStart"); !strings.Contains(got, "Keep exact matches first") || !strings.Contains(got, review.ID) {
		t.Fatalf("lost working memory for claimed task: %s", got)
	}
	submit("abc123")
	task(lead, "changes", review.ID, "Prefer the active repository")
	expectOnce(worker, review.ID+" (Rank local facts) needs changes: Prefer the active repository")
	if local {
		stopWorker()
		start(worker)
	}
	// The worker has consumed the message. A compacted session should
	// recover the feedback only while that revision still needs changes.
	if got := hook(worker, "SessionStart"); !strings.Contains(got, "Prefer the active repository") || !strings.Contains(got, "abc123") || strings.Contains(got, "task done "+review.ID) {
		t.Fatalf("lost correction after compaction: %s", got)
	}
	if local {
		// Compaction reads the recovery note without publishing status. A
		// new prompt must reach the replacement coordinator. A replayed
		// card can advance the sync clock but keeps its original event time.
		since := time.Now().UnixMilli()
		hook(worker, "UserPromptSubmit")
		waitForCards(since)
	}
	resume()
	expectOnce(lead, review.ID+" (Rank local facts) is being revised. The worker picked up the requested changes")
	if got := hook(worker, "SessionStart"); !strings.Contains(got, "Prefer the active repository") || !strings.Contains(got, "abc123") || !strings.Contains(got, "(running)") {
		t.Fatalf("lost feedback while revising: %s", got)
	}
	submit("def456")
	if got := hook(worker, "SessionStart"); strings.Contains(got, "Prefer the active repository") || !strings.Contains(got, "def456") || !strings.Contains(got, "review_required") {
		t.Fatalf("incorrect review after resubmission: %s", got)
	}
	denied, body := taskCall(e, owner.key, lead, "POST", path+"/review", map[string]any{"decision": "approve", "attempt_id": attempt})
	e.must(403, denied, body, "creator cannot approve the corrected commit")
	code, b := humanTaskCall(e, owner.session, team, "POST", path+"/review", map[string]any{"decision": "approve", "attempt_id": attempt, "note": "Confirmed correction"})
	e.must(200, code, b, "human approval")
	expectOnce(worker, review.ID+" (Rank local facts) was approved: Confirmed correction")
	expectOnce(lead, review.ID+" (Rank local facts) was approved by a person")
	var commit string
	if err := e.st.Pool.QueryRow(t.Context(), "SELECT approved_commit FROM coordination_task_attempts WHERE id=$1", attempt).Scan(&commit); err != nil || commit != "def456" {
		t.Fatalf("approved %q: %v", commit, err)
	}
}
