// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

func openMachineStream(t *testing.T, e *env, key, machine, cursor string, repoIDs ...string) (*http.Response, *bufio.Reader, int64) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	streamURL := e.srv.URL + "/coordination/machines/stream?machine_id=" + machine
	if len(repoIDs) == 1 && repoIDs[0] != "" {
		streamURL += "&repo_id=" + repoIDs[0]
	} else if len(repoIDs) > 1 {
		for _, repoID := range repoIDs {
			streamURL += "&repo_ids=" + repoID
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, streamURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+key)
	if cursor != "" {
		req.Header.Set("Last-Event-ID", cursor)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		resp.Body.Close()
		t.Fatalf("machine stream: %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	reader := bufio.NewReader(resp.Body)
	var id int64
	var event string
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			resp.Body.Close()
			t.Fatal(err)
		}
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "id: ") {
			_, _ = fmt.Sscan(strings.TrimPrefix(line, "id: "), &id)
		}
		if strings.HasPrefix(line, "event: ") {
			event = strings.TrimPrefix(line, "event: ")
		}
		if line == "" && event != "" {
			break
		}
	}
	if event != "ready" {
		resp.Body.Close()
		t.Fatalf("first machine stream event = %q, want ready", event)
	}
	return resp, reader, id
}

func nextMachineStreamID(t *testing.T, reader *bufio.Reader) int64 {
	t.Helper()
	var id int64
	event := ""
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "id: ") {
			_, _ = fmt.Sscan(strings.TrimPrefix(line, "id: "), &id)
		}
		if strings.HasPrefix(line, "event: ") {
			event = strings.TrimPrefix(line, "event: ")
		}
		if line == "" && event != "" {
			break
		}
	}
	if event != "coordination" || id == 0 {
		t.Fatalf("machine stream event = %q with id %d, want coordination with cursor", event, id)
	}
	return id
}

func TestMachineCoordinationStreamFansOutAndResumesByCursor(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("machine-stream"))
	key := e.createKey(session)
	for _, machine := range []string{"machine-a", "machine-b"} {
		code, body := e.do(nil, "", http.MethodPost, "/coordination/sync", j(map[string]any{"machine_id": machine, "leases": []any{}}), bearer(key))
		e.must(http.StatusOK, code, body, "register "+machine)
	}
	resp, reader, cursor := openMachineStream(t, e, key, "machine-a", "")
	code, body := e.do(nil, "", http.MethodPost, "/coordination/claim", j(map[string]any{
		"resource": "shop/from-machine-b.js", "intent": "changed on machine B", "session_id": "session-b",
	}), bearer(key))
	e.must(http.StatusOK, code, body, "claim from machine B")
	next := nextMachineStreamID(t, reader)
	resp.Body.Close()
	if next <= cursor {
		t.Fatalf("pushed cursor %d did not advance from %d", next, cursor)
	}

	code, body = e.do(nil, "", http.MethodPost, "/coordination/claim", j(map[string]any{
		"resource": "shop/after-reconnect.js", "intent": "changed while disconnected", "session_id": "session-b",
	}), bearer(key))
	e.must(http.StatusOK, code, body, "second claim from machine B")
	resumed, resumedReader, readyCursor := openMachineStream(t, e, key, "machine-a", fmt.Sprint(next))
	defer resumed.Body.Close()
	if readyCursor != next {
		t.Fatalf("resume ready cursor = %d, want %d", readyCursor, next)
	}
	if replayed := nextMachineStreamID(t, resumedReader); replayed <= next {
		t.Fatalf("resumed cursor = %d, want later durable event after %d", replayed, next)
	}
}

func TestProjectMachineCoordinationStreamUsesProjectScope(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	repoID := registerSharedCoordinationProject(t, e, owner)
	status, body := taskCall(e, owner.key, "codex:stream-owner", "POST", "/coordination/sync", map[string]any{
		"machine_id": "project-machine", "project_ids": []string{repoID}, "leases": []any{},
	})
	e.must(http.StatusOK, status, body, "sync project machine")
	resp, reader, cursor := openMachineStream(t, e, owner.key, "project-machine", "", repoID)
	defer resp.Body.Close()
	status, body = taskCall(e, owner.key, "codex:stream-owner", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/stream.js", "repo_id": repoID, "repo_name": "memro", "session_id": "codex:changed",
	})
	e.must(http.StatusOK, status, body, "claim in project scope")
	if got := nextMachineStreamID(t, reader); got <= cursor {
		t.Fatalf("project push cursor %d did not advance from %d", got, cursor)
	}
}

func TestMachineStreamCoversTeamAndProjectScopesAndClosesWhenProjectAccessIsLost(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, member, true)
	status, body := taskCall(e, member.key, "codex:stream-member", "POST", "/coordination/sync", map[string]any{
		"machine_id": "multi-scope-machine", "project_ids": []string{repoID}, "leases": []any{},
	})
	e.must(http.StatusOK, status, body, "sync project member machine")
	resp, reader, cursor := openMachineStream(t, e, member.key, "multi-scope-machine", "", repoID)
	defer resp.Body.Close()

	status, body = taskCall(e, owner.key, "codex:stream-owner", "POST", "/coordination/claim", map[string]any{
		"resource": "team/change.js", "session_id": "codex:team-change",
	})
	e.must(http.StatusOK, status, body, "change team scope")
	cursor = nextMachineStreamID(t, reader)
	status, body = taskCall(e, owner.key, "codex:stream-owner", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/project-change.js", "repo_id": repoID, "repo_name": "memro", "session_id": "codex:project-change",
	})
	e.must(http.StatusOK, status, body, "change project scope")
	if next := nextMachineStreamID(t, reader); next <= cursor {
		t.Fatalf("project cursor %d did not advance from team cursor %d", next, cursor)
	}

	grantCoordinationProject(t, e, owner, repoID, member, false)
	status, body = taskCall(e, owner.key, "codex:stream-owner", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/revoked-change.js", "repo_id": repoID, "repo_name": "memro", "session_id": "codex:revoked-change",
	})
	e.must(http.StatusOK, status, body, "notify revoked project scope")
	closed := make(chan struct{})
	go func() { _, _ = io.Copy(io.Discard, resp.Body); close(closed) }()
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("stream remained open after access to one subscribed scope was lost")
	}
}

func TestMessageSendToMachineStreamLatencyP95Under250ms(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("message-stream-latency"))
	key := e.createKey(session)
	for _, machine := range []string{"machine-a", "machine-b"} {
		code, body := e.do(nil, "", http.MethodPost, "/coordination/sync", j(map[string]any{"machine_id": machine, "leases": []any{}}), bearer(key))
		e.must(http.StatusOK, code, body, "register "+machine)
	}
	resp, reader, cursor := openMachineStream(t, e, key, "machine-a", "")
	defer resp.Body.Close()
	const samples = 100
	latencies := make([]time.Duration, 0, samples)
	for i := 0; i < samples; i++ {
		started := time.Now()
		code, body := e.do(nil, "", http.MethodPost, "/coordination/intent", j(map[string]any{
			"resource": "inbox/codex:recipient", "intent": fmt.Sprintf("wake sample %d", i), "session_id": "codex:sender",
		}), bearer(key))
		e.must(http.StatusOK, code, body, "send inbox message")
		next := nextMachineStreamID(t, reader)
		latencies = append(latencies, time.Since(started))
		if next <= cursor {
			t.Fatalf("cursor %d did not advance from %d", next, cursor)
		}
		cursor = next
	}
	sort.Slice(latencies, func(a, b int) bool { return latencies[a] < latencies[b] })
	p50, p95 := latencies[samples/2], latencies[samples*95/100]
	t.Logf("message send to machine stream wake over %d messages: p50 %v, p95 %v, max %v", samples, p50, p95, latencies[samples-1])
	if p95 >= 250*time.Millisecond {
		t.Fatalf("message send to machine stream p95 %v, want under 250ms", p95)
	}
}

// #276: a change made on one machine reaches another machine's stream within
// 1 second at p95. This measures the server path (write, durable cursor,
// notify, SSE delivery) against Postgres; network distance comes on top.
func TestMachineCoordinationStreamDeliversWithinASecondAtP95(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("machine-latency"))
	key := e.createKey(session)
	for _, machine := range []string{"machine-a", "machine-b"} {
		code, body := e.do(nil, "", http.MethodPost, "/coordination/sync", j(map[string]any{"machine_id": machine, "leases": []any{}}), bearer(key))
		e.must(http.StatusOK, code, body, "register "+machine)
	}
	resp, reader, cursor := openMachineStream(t, e, key, "machine-a", "")
	defer resp.Body.Close()
	const samples = 100
	latencies := make([]time.Duration, 0, samples)
	for i := 0; i < samples; i++ {
		start := time.Now()
		code, body := e.do(nil, "", http.MethodPost, "/coordination/claim", j(map[string]any{
			"resource": fmt.Sprintf("shop/latency-%03d.js", i), "intent": "status change on machine B", "session_id": "session-b",
		}), bearer(key))
		e.must(http.StatusOK, code, body, "claim from machine B")
		next := nextMachineStreamID(t, reader)
		latencies = append(latencies, time.Since(start))
		if next <= cursor {
			t.Fatalf("cursor %d did not advance from %d", next, cursor)
		}
		cursor = next
	}
	sort.Slice(latencies, func(a, b int) bool { return latencies[a] < latencies[b] })
	p50, p95 := latencies[samples/2], latencies[samples*95/100]
	t.Logf("machine push latency over %d changes: p50 %v, p95 %v, max %v", samples, p50, p95, latencies[samples-1])
	if p95 >= time.Second {
		t.Fatalf("p95 push latency %v, want under 1s", p95)
	}
}

// #277: a bare tool name from an old MCP client is qualified with its
// credential, so two clients on one account are two holders, not one "codex".
func TestBareToolSessionsAreQualifiedByCredential(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("bare-session"))
	first, second := e.createKey(session), e.createKey(session)
	for i, key := range []string{first, second} {
		code, body := e.do(nil, "", http.MethodPost, "/coordination/claim", j(map[string]any{
			"resource": fmt.Sprintf("shop/bare-%d.js", i), "intent": "old MCP client", "session_id": "codex",
		}), bearer(key))
		e.must(http.StatusOK, code, body, "claim with a bare tool name")
	}
	code, body := e.do(nil, "", http.MethodGet, "/coordination/active", nil, bearer(first))
	e.must(http.StatusOK, code, body, "active")
	var active struct {
		Claims []struct {
			Resource  string `json:"resource"`
			SessionID string `json:"session_id"`
		} `json:"claims"`
	}
	if err := json.Unmarshal(body, &active); err != nil {
		t.Fatal(err)
	}
	holders := map[string]bool{}
	for _, c := range active.Claims {
		if !strings.HasPrefix(c.Resource, "shop/bare-") {
			continue
		}
		if c.SessionID == "codex" || !strings.HasPrefix(c.SessionID, "codex:key:") {
			t.Fatalf("bare session stored as %q, want codex:key:<id>", c.SessionID)
		}
		holders[c.SessionID] = true
	}
	if len(holders) != 2 {
		t.Fatalf("two keys sending bare \"codex\" became %d holders, want 2: %s", len(holders), body)
	}
	// IDs that already name their session are untouched.
	code, body = e.do(nil, "", http.MethodPost, "/coordination/claim", j(map[string]any{
		"resource": "shop/full.js", "intent": "hook client", "session_id": "codex:019b",
	}), bearer(first))
	e.must(http.StatusOK, code, body, "claim with a full session")
	if code, body = e.do(nil, "", http.MethodGet, "/coordination/active", nil, bearer(first)); !strings.Contains(string(body), `"codex:019b"`) {
		t.Fatalf("full session changed (%d): %s", code, body)
	}
}

// #366: one sender can send at most 20 urgent messages an hour; normal
// messages are unaffected, and each urgent one is audited.
func TestUrgentMessagesAreRateLimitedPerSender(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("urgent-limit"))
	key := e.createKey(session)
	send := func(from, text string) int {
		code, _ := e.do(nil, "", http.MethodPost, "/coordination/intent", j(map[string]any{
			"resource": "inbox/codex:target", "intent": text, "session_id": from, "ttl_seconds": 600,
		}), bearer(key))
		return code
	}
	for i := 0; i < 20; i++ {
		if code := send("claude-code:boss", fmt.Sprintf("URGENT: stop %d", i)); code != http.StatusOK {
			t.Fatalf("urgent %d = %d", i, code)
		}
	}
	if code := send("claude-code:boss", "URGENT: one too many"); code != http.StatusTooManyRequests {
		t.Fatalf("21st urgent message = %d, want 429", code)
	}
	if code := send("claude-code:boss", "not urgent, still fine"); code != http.StatusOK {
		t.Fatalf("normal message after the cap = %d", code)
	}
	if code := send("claude-code:other", "URGENT: a different sender"); code != http.StatusOK {
		t.Fatalf("another sender's urgent message = %d", code)
	}
	var audited int
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM audit_log WHERE action = 'coordination.urgent_message'`).Scan(&audited); err != nil {
		t.Fatal(err)
	}
	if audited != 21 {
		t.Fatalf("audited %d urgent messages, want 21 (20 + the other sender's)", audited)
	}
}

// TestIdleMachineWakeLatency exercises the complete loopback path from a
// remote sender through Postgres, SSE, coordinator sync and the separate
// worker. Only the final terminal executable is a fixture. Run via bench/scale.
func TestIdleMachineWakeLatency(t *testing.T) {
	if os.Getenv("MEMRO_BENCH_PUSH") != "1" {
		t.Skip("run bench/scale/run.sh")
	}
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("wake-scale"))
	key := e.createKey(session)
	home := t.TempDir()
	// Isolate PATH as well as HOME. Never touch a developer's real terminal.
	shim := `#!/bin/sh
[ "$1" = thread ] && [ "$2" = send ] && [ "$3" = fixture ] || exit 1
printf x >> "$HOME/received"
`
	if err := os.WriteFile(filepath.Join(home, "t3"), []byte(shim), 0700); err != nil {
		t.Fatal(err)
	}
	module, err := filepath.Abs("../../../cli/src/local.js")
	if err != nil {
		t.Fatal(err)
	}
	const start = `
 import {pathToFileURL} from "node:url";
 import fs from "node:fs";
 const {serve}=await import(pathToFileURL(process.argv[2]));
 const local=await serve({port:0,cloud:{api:process.env.TEST_API,apiKey:process.env.TEST_KEY},
   fetchImpl:async (url, options)=>{
     const response=await fetch(url,options);
     if(url.includes("/machines/stream") && response.ok) fs.writeFileSync("ready","");
     return response;
   }});
 const session_id="codex:abcdef01";
 local.coordinator.routes["POST /coordination/claim"]({resource:"agents/"+session_id,session_id,intent:"idle",
   status:{v:1,state:"idle",tool:"codex",workspace:{kind:"t3",id:"fixture",verified:true}}});
 await local.tick(true);
 process.stdin.resume();
 process.stdin.once("end",()=>local.close());
 `
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "-e", start, ".", module)
	cmd.Dir = home
	cmd.Env = []string{"PATH=" + home, "HOME=" + home, "MEMRO_HOME=" + home, "TEST_API=" + e.srv.URL, "TEST_KEY=" + key, "MEMRO_DISABLE_CONFLICT_SCAN=1"}
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { stdin.Close(); cancel(); _ = cmd.Wait() }()
	waitFor := func(file string, size int64) {
		t.Helper()
		for until := time.Now().Add(5 * time.Second); time.Now().Before(until); {
			if stat, err := os.Stat(filepath.Join(home, file)); err == nil && stat.Size() >= size {
				return
			}
			time.Sleep(time.Millisecond)
		}
		t.Fatalf("timeout waiting for %s (%d)", file, size)
	}
	waitFor("ready", 0)
	samples, _ := strconv.Atoi(os.Getenv("SCALE_SAMPLES"))
	if samples < 1 {
		samples = 100
	}
	latencies := make([]time.Duration, samples)
	for i := range latencies {
		start := time.Now()
		code, data := e.do(nil, "", http.MethodPost, "/coordination/intent", j(map[string]any{
			"resource": "inbox/codex:abcdef01", "session_id": "claude-code:12345678", "intent": fmt.Sprintf("benchmark %d", i),
		}), bearer(key))
		e.must(http.StatusOK, code, data, "send to idle machine")
		waitFor("received", int64(i+1))
		latencies[i] = time.Since(start)
	}
	sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
	fmt.Printf("SCALE Idle machine wake (loopback, terminal fixture, %d samples) p50 %v, p95 %v, max %v\n", samples, latencies[samples/2], latencies[samples*95/100], latencies[samples-1])
}
