// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api_test

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func openMachineStream(t *testing.T, e *env, key, machine, cursor string, repoIDs ...string) (*http.Response, *bufio.Reader, int64) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	streamURL := e.srv.URL + "/coordination/machines/stream?machine_id=" + machine
	if len(repoIDs) > 0 && repoIDs[0] != "" {
		streamURL += "&repo_id=" + repoIDs[0]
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
