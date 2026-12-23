// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Expiring OAuth tokens (Jira: 1 hour, GitLab: 2 hours, Sentry: 8 hours,
// Linear apps created after October 2025: 24 hours). The access token is
// refreshed shortly before it expires, and once more if the provider answers
// 401 anyway. A connection is revoked only when the refresh itself is
// refused, i.e. the user removed the app or the grant expired.
//
// Atlassian and GitLab rotate the refresh token on every use, so two workers
// (or two API instances) refreshing at once would invalidate each other: a
// refresh holds a Postgres advisory lock on the connection and re-reads the
// credentials first, adopting a token another worker just obtained.

// tokenEndpoint describes how a provider refreshes tokens.
type tokenEndpoint struct {
	URL          string
	ClientID     string
	ClientSecret string
	JSON         bool // Atlassian takes a JSON body; others a form
	RedirectURI  string
}

const refreshEarly = 5 * time.Minute

// tokenExpiry records when a fresh access token expires (expires_in seconds).
func tokenExpiry(now time.Time, expiresIn int64) float64 {
	if expiresIn <= 0 {
		return 0
	}
	return float64(now.Unix() + expiresIn)
}

// accessToken returns a usable access token for c, refreshing it first when
// it expires soon (or always, with force).
func (m *Manager) accessToken(ctx context.Context, c *conn, ep tokenEndpoint, force bool) (string, error) {
	if !force && !m.expiresSoon(c) {
		return c.str("access_token"), nil
	}
	if c.str("refresh_token") == "" {
		if force {
			return "", &revokedError{"The provider no longer accepts this connection. Reconnect it."}
		}
		return c.str("access_token"), nil
	}
	return m.refreshToken(ctx, c, ep, force)
}

func (m *Manager) expiresSoon(c *conn) bool {
	exp, _ := c.creds["expires_at"].(float64)
	return exp > 0 && time.Unix(int64(exp), 0).Before(m.now().Add(refreshEarly))
}

func (m *Manager) refreshToken(ctx context.Context, c *conn, ep tokenEndpoint, force bool) (string, error) {
	tx, err := m.deps.Pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('connector-refresh:' || $1::text, 0))`, c.ID); err != nil {
		return "", err
	}
	// Another worker may have refreshed while this one waited for the lock.
	var sealed []byte
	if err := tx.QueryRow(ctx, `SELECT credentials FROM connector_connections WHERE id = $1`, c.ID).Scan(&sealed); err != nil {
		return "", err
	}
	latest := map[string]any{}
	if _, err := m.sealer.Open(sealed, c.ID.String(), &latest); err != nil {
		return "", &permanentError{msg: "cannot decrypt connector credentials: " + err.Error()}
	}
	if tok, _ := latest["access_token"].(string); tok != "" && tok != c.str("access_token") {
		c.creds = latest
		if !m.expiresSoon(c) {
			return tok, tx.Commit(ctx)
		}
	} else if !force && !m.expiresSoon(&conn{creds: latest}) {
		c.creds = latest
		return c.str("access_token"), tx.Commit(ctx)
	}

	refresh, _ := latest["refresh_token"].(string)
	t, err := m.exchangeRefresh(ctx, ep, refresh)
	if err != nil {
		return "", err
	}
	latest["access_token"] = t.AccessToken
	if t.RefreshToken != "" {
		latest["refresh_token"] = t.RefreshToken
	}
	latest["expires_at"] = tokenExpiry(m.now(), t.ExpiresIn)
	out, err := m.sealer.Seal(latest, c.ID.String())
	if err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `UPDATE connector_connections SET credentials = $2, updated_at = NOW() WHERE id = $1`, c.ID, out); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	c.creds = latest
	return t.AccessToken, nil
}

type refreshedToken struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	ExpiresIn    int64  `json:"expires_in"`
	Error        string `json:"error"`
}

func (m *Manager) exchangeRefresh(ctx context.Context, ep tokenEndpoint, refresh string) (*refreshedToken, error) {
	vals := map[string]string{
		"grant_type":    "refresh_token",
		"refresh_token": refresh,
		"client_id":     ep.ClientID,
		"client_secret": ep.ClientSecret,
	}
	if ep.RedirectURI != "" {
		vals["redirect_uri"] = ep.RedirectURI
	}
	var body io.Reader
	ctype := "application/x-www-form-urlencoded"
	if ep.JSON {
		b, _ := json.Marshal(vals)
		body, ctype = bytes.NewReader(b), "application/json"
	} else {
		form := url.Values{}
		for k, v := range vals {
			form.Set(k, v)
		}
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep.URL, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", ctype)
	req.Header.Set("Accept", "application/json")
	resp, err := m.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("refresh token: %w", err)
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 || resp.StatusCode == http.StatusRequestTimeout:
		return nil, apiStatus("The provider", resp)
	case resp.StatusCode >= 400:
		// invalid_grant and friends: the grant is gone; only a new sign-in helps.
		return nil, &revokedError{"The provider refused to renew access. Reconnect it."}
	}
	var t refreshedToken
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&t); err != nil {
		return nil, fmt.Errorf("invalid token refresh response")
	}
	if t.Error != "" {
		return nil, &revokedError{"The provider refused to renew access. Reconnect it."}
	}
	if t.AccessToken == "" {
		return nil, fmt.Errorf("missing refreshed access token")
	}
	return &t, nil
}

// oauthDo sends a request built with a current access token. On 401 it
// refreshes once and retries; a second 401 revokes the connection. The
// caller closes the response body.
func (m *Manager) oauthDo(ctx context.Context, c *conn, ep tokenEndpoint, build func(token string) (*http.Request, error)) (*http.Response, error) {
	token, err := m.accessToken(ctx, c, ep, false)
	if err != nil {
		return nil, err
	}
	for attempt := 0; ; attempt++ {
		req, err := build(token)
		if err != nil {
			return nil, err
		}
		resp, err := m.http.Do(req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode != http.StatusUnauthorized {
			return resp, nil
		}
		resp.Body.Close()
		if attempt > 0 || c.str("refresh_token") == "" {
			return nil, &revokedError{"The provider no longer accepts this connection. Reconnect it."}
		}
		if token, err = m.accessToken(ctx, c, ep, true); err != nil {
			return nil, err
		}
	}
}

// apiStatus classifies provider failures without including response bodies,
// URLs or tokens in durable job errors. The job queue owns the retry budget.
func apiStatus(provider string, resp *http.Response) error {
	return providerStatus(provider, resp.StatusCode, resp.Header)
}

func providerStatus(provider string, status int, h http.Header) error {
	switch {
	case status == http.StatusTooManyRequests || (status == http.StatusForbidden && (h.Get("Retry-After") != "" || h.Get("X-RateLimit-Remaining") == "0")):
		return &rateLimitedError{after: retryAfter(h, time.Minute)}
	case status == http.StatusUnauthorized:
		return &revokedError{provider + " no longer accepts this connection. Reconnect it."}
	case status >= 500 || status == http.StatusRequestTimeout || status == http.StatusConflict:
		return fmt.Errorf("%s temporarily unavailable (HTTP %d)", provider, status)
	case status >= 400:
		return &permanentError{status: status, msg: fmt.Sprintf("%s refused the request (HTTP %d). Check access and the selected sources.", provider, status)}
	}
	return nil
}

// Only an explicit access denial or missing resource may remove content.
func inaccessible(err error) bool {
	var pe *permanentError
	return errors.As(err, &pe) && (pe.status == http.StatusForbidden || pe.status == http.StatusNotFound || pe.status == http.StatusGone)
}

func retryAfter(h http.Header, fallback time.Duration) time.Duration {
	v := strings.TrimSpace(h.Get("Retry-After"))
	if s, err := strconv.ParseUint(v, 10, 32); err == nil {
		return max(time.Duration(s)*time.Second, time.Second)
	}
	if at, err := http.ParseTime(v); err == nil {
		return max(time.Until(at), time.Second)
	}
	if reset, err := strconv.ParseInt(h.Get("X-RateLimit-Reset"), 10, 64); err == nil {
		return max(time.Until(time.Unix(reset, 0))+time.Second, time.Second)
	}
	return fallback
}
