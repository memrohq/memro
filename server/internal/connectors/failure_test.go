// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package connectors

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/config"
	"github.com/memrohq/memro/server/extension"
	"github.com/memrohq/memro/server/internal/connectors/dce"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Route even hard-coded OAuth endpoints and manifest hosts to the fake.
type fakeTransport struct {
	target *url.URL
	base   http.RoundTripper
}

func (f fakeTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.URL.Scheme, r.URL.Host = f.target.Scheme, f.target.Host
	return f.base.RoundTrip(r)
}

type testIndexer struct{}

func (testIndexer) Enqueue(uuid.UUID, string, uuid.UUID, string) {}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func failureManager(t *testing.T, h http.Handler) *Manager {
	t.Helper()
	pool := testdb.Pool(t)
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	u, err := url.Parse(srv.URL)
	check(t, err)
	client := &http.Client{Transport: fakeTransport{u, srv.Client().Transport}, Timeout: 5 * time.Second}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	check(t, err)
	cfg := config.ConnectorsConfig{
		EncryptionKey: key32(), BackfillDays: 30,
		SlackClientID: "id", SlackClientSecret: "secret", SlackSigningSecret: "secret",
		GitHubAppID: "123", GitHubAppSlug: "app", GitHubClientID: "id", GitHubClientSecret: "secret", GitHubWebhookSecret: "secret",
		GitHubAppPrivateKey: string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
		LinearClientID:      "id", LinearClientSecret: "secret", LinearWebhookSecret: "secret",
		SentryClientID: "id", SentryClientSecret: "secret", SentryWebhookSecret: "secret",
		JiraClientID: "id", JiraClientSecret: "secret", JiraWebhookSecret: "secret",
		GitLabClientID: "id", GitLabClientSecret: "secret", GitLabWebhookSecret: "secret",
		NotionClientID: "id", NotionClientSecret: "secret", NotionWebhookSecret: "secret",
	}
	m, err := New(Deps{Config: config.Config{Connectors: cfg}, Pool: pool, Store: store.New(pool), Indexer: testIndexer{}, Quota: extension.PerAgentCap{}, HTTPClient: client, CatalogClient: client})
	check(t, err)
	return m
}

func testConnection(t *testing.T, m *Manager, p ProviderInfo, account, source string) *conn {
	t.Helper()
	ctx := t.Context()
	agent := "connector-" + uuid.NewString()
	check(t, m.deps.Store.CreateIdentity(ctx, agent, nil, uuid.Nil))
	t.Cleanup(func() {
		_, err := m.deps.Pool.Exec(context.Background(), "DELETE FROM agent_identities WHERE id=$1", agent)
		if err != nil {
			t.Error(err)
		}
	})
	creds := map[string]any{"access_token": "test-only", "user_token": "test-only", "bot_token": "test-only", "cloud_id": account}
	for _, f := range p.Fields {
		if f.Optional {
			continue
		}
		v := f.Placeholder
		if v == "" {
			v = "123"
		}
		switch f.Name {
		case "guildId":
			v = "123456789012345678"
		case "orgId":
			v = uuid.NewString()
		}
		creds[f.Name] = v
	}
	id, err := m.saveConnection(ctx, agent, uuid.Nil, p.Name, &authorized{accountID: account, creds: creds})
	check(t, err)
	check(t, m.replaceSources(ctx, id, []Source{{ID: source, Name: "demo"}}, true))
	row, err := m.connection(ctx, id)
	check(t, err)
	c, err := m.open(ctx, row)
	check(t, err)
	return c
}

func TestOnlyCatalogEnabledWithEncryptionKey(t *testing.T) {
	m, err := New(Deps{Config: config.Config{Connectors: config.ConnectorsConfig{EncryptionKey: key32()}}})
	check(t, err)
	for _, p := range m.Providers() {
		if p.Enabled != (p.Kind == "token") {
			t.Errorf("%s enabled=%t, kind=%s", p.Name, p.Enabled, p.Kind)
		}
	}
}

// Each registered adapter must issue a real request, relinquish the worker
// after a single failure, and persist its retry decision in Postgres.
func TestProviderFailures(t *testing.T) {
	var status, calls atomic.Int32
	m := failureManager(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if code := int(status.Swap(200)); code != 200 {
			w.Header().Set("Retry-After", "73")
			http.Error(w, "test-only provider secret", code)
			return
		}
		switch {
		case strings.Contains(r.URL.Path, "conversations.history"):
			fmt.Fprint(w, `{"ok":true}`)
		case strings.Contains(r.URL.Path, "/projects/"):
			fmt.Fprint(w, "[]")
		default:
			fmt.Fprint(w, "{}")
		}
	}))
	if len(m.Providers()) != len(m.providers) {
		t.Fatal("unlisted registered provider")
	}
	for _, p := range m.Providers() {
		t.Run(p.Name, func(t *testing.T) {
			if !p.Enabled {
				t.Fatal("test credentials did not enable provider")
			}
			ctx := t.Context()
			c := testConnection(t, m, p, "123", "42")
			j := &job{ConnectionID: c.ID, Kind: jobSync, Key: "42"}
			if p.Name == ProviderGitHub {
				j.Kind, j.Key = jobSources, jobSources
			} // the user's grant, not a short-lived installation token
			check(t, m.deps.Pool.QueryRow(ctx, "INSERT INTO connector_jobs(connection_id,kind,key) VALUES ($1,$2,$3) RETURNING id", c.ID, j.Kind, j.Key).Scan(&j.ID))
			run := func(code int) {
				t.Helper()
				status.Store(int32(code))
				calls.Store(0)
				check(t, m.deps.Pool.QueryRow(ctx, "UPDATE connector_jobs SET attempts=attempts+1,locked_until=now()+interval '5 minutes' WHERE id=$1 RETURNING attempts", j.ID).Scan(&j.Attempts))
				m.runJob(ctx, j)
				if calls.Load() != 1 && code != 200 {
					t.Fatalf("HTTP %d made %d calls before yielding", code, calls.Load())
				}
			}
			for _, tc := range []struct{ code, attempts, wait int }{{429, 0, 73}, {503, 1, 30}} {
				start := time.Now()
				run(tc.code)
				var at time.Time
				var attempts int
				var detail string
				check(t, m.deps.Pool.QueryRow(ctx, "SELECT run_at,attempts,last_error FROM connector_jobs WHERE id=$1", j.ID).Scan(&at, &attempts, &detail))
				card, err := m.List(ctx, c.AgentID)
				check(t, err)
				if len(card) != 1 || card[0].NextRetryAt == nil || !card[0].NextRetryAt.Equal(at) || card[0].LastError == "" || strings.Contains(card[0].LastError, "test-only") || card[0].SyncLagSeconds != nil {
					t.Fatalf("retry health: %s", mustJSON(card))
				}
				if attempts != tc.attempts || at.Before(start.Add(time.Duration(tc.wait)*time.Second-time.Millisecond)) || at.After(time.Now().Add(time.Duration(tc.wait)*time.Second)) || strings.Contains(detail, "test-only") {
					t.Fatalf("HTTP %d attempts=%d, retry in %v, detail=%q", tc.code, attempts, time.Until(at), detail)
				}
			}
			run(200)
			list, err := m.List(ctx, c.AgentID)
			check(t, err)
			if len(list) != 1 || list[0].PendingJobs != 0 || list[0].Status != StatusActive || calls.Load() == 0 || list[0].NextRetryAt != nil || list[0].LastError != "" {
				t.Fatalf("did not recover: %s", mustJSON(list))
			}
			check(t, m.deps.Pool.QueryRow(ctx, "INSERT INTO connector_jobs(connection_id,kind,key) VALUES ($1,$2,$3) RETURNING id", c.ID, j.Kind, j.Key).Scan(&j.ID))
			run(422)
			list, err = m.List(ctx, c.AgentID)
			check(t, err)
			if len(list) != 1 || list[0].PendingJobs != 0 || list[0].Status != StatusError || list[0].LastError == "" || list[0].NextRetryAt != nil {
				t.Fatalf("permanent error: %s", mustJSON(list))
			}
			check(t, m.setStatus(ctx, c.ID, StatusActive, ""))
			check(t, m.deps.Pool.QueryRow(ctx, "INSERT INTO connector_jobs(connection_id,kind,key) VALUES ($1,$2,$3) RETURNING id", c.ID, j.Kind, j.Key).Scan(&j.ID))
			run(401)
			list, err = m.List(ctx, c.AgentID)
			check(t, err)
			if len(list) != 1 || list[0].PendingJobs != 0 || list[0].Status != StatusRevoked || list[0].NextRetryAt != nil || list[0].LastError != list[0].StatusDetail || !strings.Contains(strings.ToLower(list[0].StatusDetail), "reconnect") || strings.Contains(list[0].StatusDetail, "test-only") {
				t.Fatalf("revocation: %s", mustJSON(list))
			}
		})
	}
}

func TestProviderStatusAndBackoff(t *testing.T) {
	h := http.Header{}
	h.Set("Retry-After", time.Now().Add(5*time.Minute).UTC().Format(http.TimeFormat))
	for _, code := range []int{429, 403} {
		var rl *rateLimitedError
		if err := providerStatus("test", code, h); !errors.As(err, &rl) || rl.after < 290*time.Second || rl.after > 300*time.Second {
			t.Fatalf("HTTP date %d: %v", code, err)
		}
	}
	for i, want := range []time.Duration{30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 16 * time.Minute, 32 * time.Minute, time.Hour} {
		if got := backoff(i + 1); got != want {
			t.Fatalf("attempt %d: %v", i+1, got)
		}
	}
	// HTTP 200 with GraphQL errors cannot become a successful empty sync.
	for _, tc := range []struct {
		code string
		want int
	}{{"RATELIMITED", 429}, {"UNAUTHENTICATED", 401}, {"FORBIDDEN", 403}, {"INTERNAL_SERVER_ERROR", 502}} {
		raw := fmt.Sprintf(`{"data":{"issue":null},"errors":[{"extensions":{"code":%q}}]}`, tc.code)
		if got := dce.GraphQLStatus([]byte(raw)); got != tc.want {
			t.Fatalf("%s classified as %d", tc.code, got)
		}
	}
}

func TestMultiChunkItemReplay(t *testing.T) {
	m := failureManager(t, http.NotFoundHandler())
	c := testConnection(t, m, m.providers[ProviderLinear].info(), "123", "42")
	it := item{Key: "issue-1", SourceID: "42", Type: "semantic", Header: "Issue",
		Body: strings.Repeat("Multiple chunks of a long issue. ", 600), Meta: map[string]any{"priority": "high"}}
	want := len(it.chunks())
	if want < 2 {
		t.Fatal("expected several chunks")
	}
	for range 2 {
		check(t, m.storeItem(t.Context(), c, it))
		var count int
		check(t, m.deps.Pool.QueryRow(t.Context(), `SELECT count(*) FROM memories
			WHERE connection_id = $1 AND source_item = $2 AND metadata->>'priority' = 'high'`, c.ID, it.Key).Scan(&count))
		if count != want {
			t.Fatalf("stored %d chunks, want %d", count, want)
		}
	}
}

// A verified delivery can fan out to several installations of one account.
// Exercise the real policies for each delete without granting the worker DDL.
func TestWebhookDeletesUnderConnectionScope(t *testing.T) {
	ctx := t.Context()
	m := failureManager(t, http.NotFoundHandler())
	account := uuid.NewString()
	for range 2 {
		c := testConnection(t, m, m.providers[ProviderLinear].info(), account, "42")
		check(t, m.storeItem(ctx, c, item{Key: "one", SourceID: "42", Type: "semantic", Body: "stored issue"}))
	}
	tx, err := testdb.Pool(t).Begin(ctx)
	check(t, err)
	defer tx.Rollback(ctx)
	role := "webhook_" + uuid.NewString()[:8]
	if _, err := tx.Exec(ctx, "CREATE ROLE "+role+" NOLOGIN NOSUPERUSER NOBYPASSRLS"); err != nil {
		t.Skipf("need CREATEROLE: %v", err)
	}
	_, err = tx.Exec(ctx, "GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO "+role+"; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO "+role+"; SET LOCAL ROLE "+role)
	check(t, err)
	removed, err := m.applyChange(ctx, tx, ProviderLinear, webhookChange{account: account, deleteKey: "one"})
	check(t, err)
	if len(removed) != 2 || removed[0].count != 1 || removed[1].count != 1 {
		t.Fatalf("expected one removal for each connection, got %d connections", len(removed))
	}
}
