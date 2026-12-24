// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package connectors

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/memrohq/memro/server/extension"
)

// Exercise each native cursor shape. The first two items are durable, then
// the fourth write fails. Replay must fetch page two and finish with four
// unique items. Slack and GitHub have separate asynchronous paths below.
func TestNativePageRecovery(t *testing.T) {
	for _, name := range []string{ProviderLinear, ProviderJira, ProviderGitLab, ProviderNotion, ProviderSentry} {
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			m := failureManager(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				path := r.URL.Path
				if strings.HasSuffix(path, "/notes") || strings.HasSuffix(path, "/pipelines") {
					fmt.Fprint(w, "[]")
					return
				}
				if strings.HasSuffix(path, "/events/latest/") || strings.HasSuffix(path, "/children") {
					fmt.Fprint(w, "{}")
					return
				}
				raw, _ := io.ReadAll(r.Body)
				second := strings.Contains(string(raw), `"p2"`) || strings.Contains(r.URL.RawQuery, "=p2")
				start, end := 1, 2
				if second {
					start, end = 3, 4
				}
				if name == ProviderNotion && !strings.Contains(string(raw), `"sorts"`) {
					start, end = 1, 4
				} // deletion sweep
				var rows []map[string]any
				for n := start; n <= end; n++ {
					stamp := time.Date(2026, 10, n, 10, 30, 0, 0, time.UTC)
					id := fmt.Sprint(n)
					rows = append(rows, map[string]any{"id": id, "key": "A-" + id, "iid": n, "title": "record " + id, "description": "record " + id,
						"updatedAt": stamp, "lastSeen": stamp, "updated_at": stamp, "last_edited_time": stamp, "team": map[string]string{"id": "42"},
						"project": map[string]string{"slug": "42"}, "fields": map[string]any{"project": map[string]string{"key": "42"}, "summary": "record " + id, "updated": stamp}})
					if name == ProviderGitLab {
						rows[len(rows)-1]["id"] = n
					}
				}
				var response any = rows
				switch name {
				case ProviderLinear:
					response = map[string]any{"data": map[string]any{"team": map[string]any{"issues": map[string]any{"nodes": rows, "pageInfo": map[string]any{"hasNextPage": !second, "endCursor": "p2"}}}}}
				case ProviderJira:
					response = map[string]any{"issues": rows, "nextPageToken": "p2", "isLast": second}
				case ProviderNotion:
					response = map[string]any{"results": rows, "next_cursor": "p2", "has_more": end == 2}
				case ProviderGitLab:
					if !second {
						w.Header().Set("X-Next-Page", "p2")
					}
				case ProviderSentry:
					if !second {
						w.Header().Set("Link", `<https://fake.invalid/issues/?cursor=p2>; rel="next"; results="true"`)
					}
				}
				_ = json.NewEncoder(w).Encode(response)
			}))
			c := testConnection(t, m, m.providers[name].info(), "123", "42")
			j := &job{ConnectionID: c.ID, Kind: jobSync, Key: "42"}
			check(t, m.dispatch(ctx, j))
			before, err := m.source(ctx, c.ID, "42")
			check(t, err)
			if before.LastSyncedAt != nil || !strings.Contains(before.cursor, "p2") {
				t.Fatal("missing second page cursor")
			}
			m.deps.Quota = interruptedWrite{}
			if err := m.dispatch(ctx, j); !errors.Is(err, context.Canceled) {
				t.Fatalf("expected fourth write to fail: %v", err)
			}
			partial, err := m.source(ctx, c.ID, "42")
			check(t, err)
			if partial.cursor != before.cursor || partial.LastSyncedAt != nil {
				t.Fatal("partial page published")
			}
			m.deps.Quota = extension.PerAgentCap{}
			check(t, m.dispatch(ctx, j))
			cards, err := m.List(ctx, c.AgentID)
			check(t, err)
			if len(cards) != 1 || cards[0].ItemsSyncedTotal != 4 || cards[0].ItemsSyncedLastRun != 4 || cards[0].Memories != 4 || cards[0].LastSyncedAt == nil {
				t.Fatalf("recovery: %s", mustJSON(cards))
			}
		})
	}
}

// GitHub sync pages enqueue keyed jobs for the full issue and comments.
// Simulate losing the process after queuing one issue of the final page.
func TestGitHubPageRecovery(t *testing.T) {
	ctx := t.Context()
	stamp := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	m := failureManager(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/access_tokens") {
			_ = json.NewEncoder(w).Encode(map[string]any{"token": "test-token", "expires_at": stamp.Add(2 * time.Hour)})
			return
		}
		start, end := 1, githubPageSize
		if r.URL.Query().Get("since") == stamp.Format(time.RFC3339) {
			start, end = githubPageSize+1, githubPageSize+2
		}
		var rows []githubIssue
		for n := start; n <= end; n++ {
			rows = append(rows, githubIssue{Number: n, UpdatedAt: stamp})
		}
		_ = json.NewEncoder(w).Encode(rows)
	}))
	c := testConnection(t, m, m.github.info(), "123", "42")
	j := &job{ConnectionID: c.ID, Kind: jobSync, Key: "42"}
	check(t, m.dispatch(ctx, j))
	check(t, m.enqueue(ctx, nil, c.ID, jobItem, fmt.Sprintf("42#%d", githubPageSize+1), map[string]any{"repo": "demo", "number": githubPageSize + 1}, 0))
	restarted, err := New(m.deps)
	check(t, err)
	check(t, restarted.dispatch(ctx, j))
	var count, unique int
	check(t, m.deps.Pool.QueryRow(ctx, `SELECT count(*),count(distinct key) FROM connector_jobs WHERE connection_id=$1 AND kind='item'`, c.ID).Scan(&count, &unique))
	if count != githubPageSize+2 || unique != count {
		t.Fatalf("got %d jobs, %d distinct", count, unique)
	}
	cards, err := m.List(ctx, c.AgentID)
	check(t, err)
	if len(cards) != 1 || cards[0].ItemsSyncedLastRun != int64(count) || cards[0].LastSyncedAt == nil {
		t.Fatalf("recovery: %s", mustJSON(cards))
	}
}
