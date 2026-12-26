// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package connectors

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Delete the first job before replay. A pending-job unique index must not
// mask a missing receipt. Only the seven native providers have webhook routes.
func TestNativeWebhookDelivery(t *testing.T) {
	m := failureManager(t, http.NotFoundHandler())
	ctx := t.Context()
	type route struct {
		handler                func(context.Context, http.Header, []byte) int
		header, idHeader, body string
	}
	routes := map[string]route{
		ProviderSlack: {func(ctx context.Context, h http.Header, b []byte) int {
			code, _ := m.SlackEvents(ctx, h, b)
			return code
		}, "", "", `{"type":"event_callback","event_id":"%s","team_id":"123","event":{"type":"message","channel":"42","ts":"1700000000.001","text":"hello"}}`},
		ProviderGitHub: {m.GitHubWebhook, "X-Hub-Signature-256", "X-GitHub-Delivery", `{"installation":{"id":123},"repository":{"id":42,"full_name":"org/repo"},"issue":{"number":1}}`},
		ProviderLinear: {m.LinearWebhook, "Linear-Signature", "Linear-Delivery", `{"type":"Issue","action":"update","organizationId":"123","data":{"id":"i"}}`},
		ProviderJira:   {m.JiraWebhook, "X-Hub-Signature", "X-Atlassian-Webhook-Identifier", `{"webhookEvent":"jira:issue_updated","issue":{"self":"https://api.atlassian.com/ex/jira/123/rest/api/3/issue/A-1","key":"A-1","fields":{"project":{"key":"42"}}}}`},
		ProviderNotion: {m.NotionWebhook, "X-Notion-Signature", "", `{"id":"%s","type":"page.content_updated","workspace_id":"123","entity":{"type":"page","id":"page1"}}`},
		ProviderSentry: {m.SentryWebhook, "Sentry-Hook-Signature", "Request-ID", `{"action":"created","data":{"issue":{"id":"1","project":{"slug":"42"}}}}`},
		ProviderGitLab: {m.GitLabWebhook, "X-Gitlab-Token", "Idempotency-Key", `{"object_kind":"merge_request","project":{"id":42},"object_attributes":{"iid":1}}`},
	}
	for _, p := range m.Providers() {
		if p.Kind == "token" {
			continue
		}
		t.Run(p.Name, func(t *testing.T) {
			r, ok := routes[p.Name]
			if !ok {
				t.Fatal("missing native route")
			}
			c := testConnection(t, m, p, "123", "42")
			id := uuid.NewString()
			body := []byte(strings.ReplaceAll(r.body, "%s", id))
			mac := hmac.New(sha256.New, []byte("secret"))
			mac.Write(body)
			signature := hex.EncodeToString(mac.Sum(nil))
			h := http.Header{}
			switch p.Name {
			case ProviderSlack:
				h = slackHeaders("secret", m.now(), body)
			case ProviderGitLab:
				signature = "secret"
			case ProviderGitHub:
				h.Set("X-GitHub-Event", "issues")
				signature = "sha256=" + signature
			case ProviderJira, ProviderNotion:
				signature = "sha256=" + signature
			case ProviderSentry:
				h.Set("Sentry-Hook-Timestamp", strconv.FormatInt(m.now().Unix(), 10))
			}
			if r.header != "" {
				h.Set(r.header, signature)
			}
			if r.idHeader != "" {
				h.Set(r.idHeader, id)
			}
			for _, want := range []int64{1, 0} {
				code := r.handler(ctx, h, body)
				if code < 200 || code >= 300 {
					t.Fatalf("webhook HTTP %d", code)
				}
				tag, err := m.deps.Pool.Exec(ctx, "DELETE FROM connector_jobs WHERE connection_id=$1", c.ID)
				check(t, err)
				if tag.RowsAffected() != want {
					t.Fatalf("got %d jobs, want %d", tag.RowsAffected(), want)
				}
			}
		})
	}
	id := uuid.NewString()
	failure := errors.New("simulated enqueue failure")
	if _, err := m.delivery(ctx, "slack", id, func(pgx.Tx) error { return failure }); !errors.Is(err, failure) {
		t.Fatal(err)
	}
	claimed, err := m.ClaimWebhookDelivery(ctx, "slack", id)
	check(t, err)
	if !claimed {
		t.Fatal("failed transaction consumed delivery")
	}
}

func TestJiraWebhookRoutesSiteHostedSelfByConnectionSite(t *testing.T) {
	m := failureManager(t, http.NotFoundHandler())
	ctx := t.Context()
	matching := testConnection(t, m, m.jira.info(), "cloud-a", "ENG")
	other := testConnection(t, m, m.jira.info(), "cloud-b", "ENG")
	matching.creds["site_url"] = "https://acme.atlassian.net"
	other.creds["site_url"] = "https://other.atlassian.net"
	check(t, matching.saveCreds(ctx))
	check(t, other.saveCreds(ctx))

	body := []byte(`{"webhookEvent":"jira:issue_updated","issue":{"self":"https://acme.atlassian.net/rest/api/3/issue/ENG-5","key":"ENG-5","fields":{"project":{"key":"ENG"}}}}`)
	mac := hmac.New(sha256.New, []byte("secret"))
	mac.Write(body)
	h := http.Header{"X-Hub-Signature": {"sha256=" + hex.EncodeToString(mac.Sum(nil))}, "X-Atlassian-Webhook-Identifier": {uuid.NewString()}}
	if code := m.JiraWebhook(ctx, h, body); code != http.StatusOK {
		t.Fatalf("webhook HTTP %d", code)
	}
	var matchingJobs, otherJobs int
	check(t, m.deps.Pool.QueryRow(ctx, "SELECT count(*) FROM connector_jobs WHERE connection_id=$1", matching.ID).Scan(&matchingJobs))
	check(t, m.deps.Pool.QueryRow(ctx, "SELECT count(*) FROM connector_jobs WHERE connection_id=$1", other.ID).Scan(&otherJobs))
	if matchingJobs != 1 || otherJobs != 0 {
		t.Fatalf("site-hosted webhook queued matching=%d other=%d jobs, want 1 and 0", matchingJobs, otherJobs)
	}
}

// Every adapter converges at this boundary. A stale edit must not move
// the source, undo a delete, or overwrite a newer identical-content edit.
func TestProviderEditOrdering(t *testing.T) {
	m := failureManager(t, http.NotFoundHandler())
	for _, p := range m.Providers() {
		t.Run(p.Name, func(t *testing.T) {
			ctx := t.Context()
			c := testConnection(t, m, p, "123", "42")
			at := time.Now().UTC().Truncate(time.Second)
			put := func(source, body string, sec int) {
				check(t, m.storeItem(ctx, c, item{Key: "item", SourceID: source, Body: body, Type: "semantic", Version: at.Add(time.Duration(sec) * time.Second)}))
			}
			assert := func(want string) {
				t.Helper()
				var got, source string
				check(t, m.deps.Pool.QueryRow(ctx, `SELECT i.source_id,coalesce(string_agg(mm.content,''),'') FROM connector_items i
 LEFT JOIN memories mm ON mm.connection_id=i.connection_id AND mm.source_item=i.item_key
 WHERE i.connection_id=$1 AND i.item_key='item' GROUP BY i.source_id`, c.ID).Scan(&source, &got))
				if got != want || source != "42" {
					t.Fatalf("got %q in %q, want %q in 42", got, source, want)
				}
			}
			put("42", "newer", 2)
			put("42", "newer", 4)
			put("old", "stale poll", 3)
			check(t, m.removeItemAt(ctx, c, "item", at.Add(3*time.Second)))
			assert("newer")
			check(t, m.removeItemAt(ctx, c, "item", at.Add(5*time.Second)))
			put("old", "stale poll", 4)
			put("old", "tie", 5)
			assert("")
			put("42", "restored", 6)
			assert("restored")
		})
	}
}

func TestSlackDeleteSurvivesRenderAndLatePoll(t *testing.T) {
	m := failureManager(t, http.NotFoundHandler())
	ctx := t.Context()
	c := testConnection(t, m, m.slack.info(), "123", "42")
	const ts = "1700000000.001"
	key, _ := slackItemKey("42", ts)
	poll := func() {
		check(t, m.slack.merge(ctx, c, "42", "eng", []slackMessage{{TS: ts, Text: "old"}}, false))
		check(t, m.slack.render(ctx, c, key))
	}
	poll()
	check(t, m.slack.applyEvent(ctx, c, []byte(`{"subtype":"message_deleted","channel":"42","deleted_ts":"1700000000.001","event_ts":"1700000001.001"}`)))
	check(t, m.slack.render(ctx, c, key))
	poll()
	var count int
	check(t, m.deps.Pool.QueryRow(ctx, "SELECT count(*) FROM memories WHERE connection_id=$1", c.ID).Scan(&count))
	if count != 0 {
		t.Fatal("late history resurrected last deleted message")
	}
}

// A worker dies after one of two channel-day writes on page 126. Start a
// new manager over the same database. The new worker has no in-memory state.
func TestBackfillCrash50000(t *testing.T) {
	const total, perPage, interrupted = 50000, 200, 125
	ctx := t.Context()
	crash, cancel := context.WithCancel(ctx)
	defer cancel()
	var lookups, hits atomic.Int32
	start := time.Now().UTC().Truncate(24 * time.Hour).Add(-24 * time.Hour)
	m := failureManager(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "users.info") {
			if lookups.Add(1) == 2 {
				cancel()
			}
			fmt.Fprint(w, `{"ok":true}`)
			return
		}
		if !strings.HasSuffix(r.URL.Path, "conversations.history") {
			t.Errorf("unexpected path %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		if err := r.ParseForm(); err != nil {
			t.Error(err)
			return
		}
		page, _ := strconv.Atoi(r.Form.Get("cursor"))
		if page == interrupted {
			hits.Add(1)
		}
		messages := make([]slackMessage, perPage)
		for i := range messages {
			n := page*perPage + i
			day := n / 100
			ts := start.AddDate(0, 0, -day).Add(time.Duration(100-n%100) * time.Second)
			messages[i] = slackMessage{TS: strconv.FormatInt(ts.Unix(), 10) + ".000001", Text: strconv.Itoa(n)}
			if page == interrupted {
				messages[i].User = fmt.Sprintf("U%d", day)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "messages": messages, "has_more": (page+1)*perPage < total, "response_metadata": map[string]string{"next_cursor": strconv.Itoa(page + 1)}})
	}))
	m.cfg.BackfillDays = 600
	m.deps.Config.Connectors.BackfillDays = 600
	c := testConnection(t, m, m.slack.info(), "123", "42")
	check(t, m.enqueue(ctx, nil, c.ID, jobSync, "42", nil, 0))
	for page := 0; page < total/perPage; page++ {
		// Scope leases to this fixture so unrelated jobs in a shared DB stay untouched.
		var j job
		check(t, m.deps.Pool.QueryRow(ctx, `UPDATE connector_jobs SET locked_until=NOW()+interval '5 minutes',attempts=attempts+1 WHERE connection_id=$1 AND kind='sync' AND (locked_until IS NULL OR locked_until < NOW()) RETURNING id,connection_id,kind,key,attempts`, c.ID).Scan(&j.ID, &j.ConnectionID, &j.Kind, &j.Key, &j.Attempts))
		if page == interrupted && hits.Load() == 0 {
			if err := m.dispatch(crash, &j); !errors.Is(err, context.Canceled) {
				t.Fatalf("interruption: %v", err)
			}
			var count int
			check(t, m.deps.Pool.QueryRow(ctx, "SELECT count(*) FROM connector_items WHERE connection_id=$1", c.ID).Scan(&count))
			if count != page*2+1 {
				t.Fatalf("crashed after %d days, want %d", count, page*2+1)
			}
			src, err := m.source(ctx, c.ID, "42")
			check(t, err)
			var cur slackCursor
			check(t, json.Unmarshal([]byte(src.cursor), &cur))
			if cur.Page != strconv.Itoa(page) || src.LastSyncedAt != nil {
				t.Fatalf("partial page published: %+v", src)
			}
			_, err = m.deps.Pool.Exec(ctx, "UPDATE connector_jobs SET locked_until=NOW()-interval '1 second' WHERE id=$1", j.ID)
			check(t, err)
			m, err = New(m.deps)
			check(t, err)
			page--
			continue
		}
		check(t, m.dispatch(ctx, &j))
		check(t, m.finishJob(ctx, j.ID))
	}
	var count, distinct, lo, hi int
	check(t, m.deps.Pool.QueryRow(ctx, `SELECT count(*),count(DISTINCT n),min(n),max(n) FROM
 (SELECT (v->>'text')::int AS n FROM connector_items i, jsonb_each(i.document->'messages') AS e(k,v) WHERE i.connection_id=$1) x`, c.ID).Scan(&count, &distinct, &lo, &hi))
	if count != total || distinct != total || lo != 0 || hi != total-1 || hits.Load() != 2 {
		t.Fatalf("count=%d distinct=%d range=%d..%d interrupted page requests=%d", count, distinct, lo, hi, hits.Load())
	}
	list, err := m.List(ctx, c.AgentID)
	check(t, err)
	if len(list) != 1 || list[0].LastSyncedAt == nil || list[0].ItemsSyncedLastRun != total || list[0].ItemsSyncedTotal != total {
		t.Fatal("wrong completed backfill statistics")
	}
}
