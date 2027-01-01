// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The files below live next to the hooks (cli/src/hook.js) and mean the same
// there: an agent started here is one session to both.
func memroDir(parts ...string) string {
	home, _ := os.UserHomeDir()
	home = cmp(os.Getenv("MEMRO_HOME"), home)
	return filepath.Join(append([]string{home, ".memro"}, parts...)...)
}

var unsafeChars = regexp.MustCompile(`[^\w-]`)

func sessionFile(kind, session, ext string) string {
	return memroDir("hooks", kind+"-"+unsafeChars.ReplaceAllString(session, "_")+ext)
}

func readTask(session string) string {
	b, _ := os.ReadFile(sessionFile("task", session, ".txt"))
	return string(b)
}

// The task can be an approval prompt holding a command: private to this user, and redacted.
func writeTask(session, task string) {
	_ = os.MkdirAll(memroDir("hooks"), 0o700)
	file := sessionFile("task", session, ".txt")
	_ = os.WriteFile(file, []byte(redactTask(task)), 0o600)
	_ = os.Chmod(file, 0o600) // an existing file keeps its old mode otherwise
}

// memro talks to the Memro server, or to this machine's coordinator for the
// routes it answers when `memro local on` enabled it (ADR 0038).
type memro struct {
	api, key string
	client   *http.Client

	mu        sync.Mutex
	local     *localTarget
	checkedAt time.Time
}

type localTarget struct{ url, token string }

var localRoutes = map[string]bool{"/coordination/claim": true, "/coordination/release": true, "/coordination/active": true}

// loadConfig reads the key `memro connect` saved, or $MEMRO_API_KEY / $MEMRO_API_URL.
func loadConfig() (*memro, error) {
	var creds struct {
		APIKey   string `json:"api_key"`
		APIURL   string `json:"api_url"`
		KeyStore string `json:"api_key_store"`
	}
	if b, err := os.ReadFile(memroDir("credentials.json")); err == nil {
		_ = json.Unmarshal(b, &creds)
	}
	if creds.APIKey == "" && creds.KeyStore == "keychain" && os.Getenv("MEMRO_API_KEY") == "" {
		creds.APIKey = keychainKey(strings.TrimRight(cmp(creds.APIURL, "https://api.memro.co"), "/"))
	}
	saved := strings.TrimRight(cmp(creds.APIURL, "https://api.memro.co"), "/")
	api := strings.TrimRight(cmp(os.Getenv("MEMRO_API_URL"), saved), "/")
	key := os.Getenv("MEMRO_API_KEY")
	if key == "" && creds.APIKey != "" && api != saved {
		// A saved key only goes to the server it was made for.
		return nil, fmt.Errorf("no saved key for %s: set MEMRO_API_KEY, or run `npx memro-cli connect --api %s`", api, api)
	}
	key = cmp(key, creds.APIKey)
	if key == "" {
		return nil, errors.New("not connected: run `npx memro-cli connect` first, so approvals can reach your phone")
	}
	return &memro{api: api, key: key, client: &http.Client{Timeout: 10 * time.Second}}, nil
}

// keychainKey reads the key memro-cli moved into the OS keychain (#284).
func keychainKey(account string) string {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("security", "find-generic-password", "-s", "memro", "-a", account, "-w")
	case "linux":
		cmd = exec.Command("secret-tool", "lookup", "service", "memro", "account", account)
	default:
		return ""
	}
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func cmp(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

// localCoordinator is the running local coordinator, if enabled. The hooks
// start it; a missing one is looked for again at most every 10 s.
func (m *memro) localCoordinator(ctx context.Context) *localTarget {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.local != nil || time.Since(m.checkedAt) < 10*time.Second {
		return m.local
	}
	m.checkedAt = time.Now()
	var s struct {
		Enabled bool   `json:"enabled"`
		Port    int    `json:"port"`
		Token   string `json:"token"`
	}
	b, err := os.ReadFile(memroDir("local.json"))
	if err != nil || json.Unmarshal(b, &s) != nil || !s.Enabled || s.Port == 0 || s.Token == "" {
		return nil
	}
	url := fmt.Sprintf("http://127.0.0.1:%d", s.Port)
	ctx, cancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url+"/health", nil)
	if res, err := m.client.Do(req); err == nil {
		res.Body.Close()
		if res.StatusCode == http.StatusOK {
			m.local = &localTarget{url: url, token: s.Token}
		}
	}
	return m.local
}

// call sends a request as `session` (also in X-Session-Id, as the hooks do)
// and decodes the JSON answer into out.
func (m *memro) call(ctx context.Context, route string, body any, session string, out any) error {
	base, token := m.api, m.key
	if localRoutes[route] {
		if l := m.localCoordinator(ctx); l != nil {
			base, token = l.url, l.token
		}
	}
	method, payload := http.MethodGet, []byte(nil)
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		method, payload = http.MethodPost, b
	}
	for retry := 0; ; retry++ {
		var reader io.Reader
		if payload != nil {
			reader = bytes.NewReader(payload)
		}
		req, err := http.NewRequestWithContext(ctx, method, base+route, reader)
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if session != "" {
			req.Header.Set("X-Session-Id", session)
		}
		res, err := m.client.Do(req)
		if err != nil {
			return err
		}
		if res.StatusCode == http.StatusTooManyRequests {
			res.Body.Close()
			delay := rateLimitDelay(res.Header.Get("Retry-After"), retry)
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
				continue
			}
		}
		defer res.Body.Close()
		if res.StatusCode >= 300 {
			msg, _ := io.ReadAll(io.LimitReader(res.Body, 512))
			return fmt.Errorf("%s: %d %s", route, res.StatusCode, strings.TrimSpace(string(msg)))
		}
		if out == nil {
			return nil
		}
		return json.NewDecoder(res.Body).Decode(out)
	}
}

func rateLimitDelay(header string, retry int) time.Duration {
	if seconds, err := strconv.Atoi(strings.TrimSpace(header)); err == nil && seconds > 0 {
		return time.Duration(seconds) * time.Second
	}
	if at, err := http.ParseTime(header); err == nil {
		if delay := time.Until(at); delay > 0 {
			return delay
		}
	}
	seconds := 1 << min(retry, 5)
	if seconds > 30 {
		seconds = 30
	}
	return time.Duration(seconds) * time.Second
}

// setStatus claims agents/<session> with the same checkout, branch and changed
// path tags as the CLI hooks; "waiting for you" also pushes to the phone.
func (m *memro) setStatus(ctx context.Context, session, cwd, state, text string, since time.Time) error {
	return m.setTaskStatus(ctx, session, cwd, state, text, since, "", "")
}

func (m *memro) setTaskStatus(ctx context.Context, session, cwd, state, text string, since time.Time, taskID, attemptID string) error {
	repo := repoOf(cwd)
	intent := redactTask(fmt.Sprintf("%s · %s — %s", state, repo, text))
	for _, tag := range statusTags(cwd) {
		intent += " [" + tag + "]"
	}
	body := map[string]any{
		"resource":    "agents/" + session,
		"session_id":  session,
		"intent":      intent,
		"status":      map[string]any{"v": 1, "state": strings.ReplaceAll(state, " ", "_"), "state_since": since.UTC(), "task": redactTask(text), "repo": repo},
		"ttl_seconds": 7200,
	}
	if taskID != "" {
		body["task_id"] = taskID
	}
	if attemptID != "" {
		body["attempt_id"] = attemptID
	}
	return m.call(ctx, "/coordination/claim", body, session, nil)
}

func (m *memro) clearStatus(ctx context.Context, session string) error {
	return m.call(ctx, "/coordination/release", map[string]any{
		"resource": "agents/" + session, "session_id": session, "status": "completed",
	}, session, nil)
}

type message struct {
	ReceiptRequested bool   `json:"receipt_requested"`
	ID               string `json:"id"`
	From             string `json:"session_id"`
	Text             string `json:"intent"`
	Address          string `json:"resource"`
	FromPerson       bool   `json:"from_person"` // sent by a person signed in to the apps, not with an agent's key
}

// answers returns messages a person sent the session that it hasn't seen, and
// marks them seen in the same file the hook uses, so the hook doesn't deliver
// them again. Messages from agents' keys are left for the hook (anyone false):
// an agent, perhaps a prompt-injected one, must not approve another agent's
// prompt. An idle --listen run takes them too (anyone true): they start a turn,
// whose permission prompts still go to the person.
func (m *memro) answers(ctx context.Context, session string, anyone bool) ([]message, error) {
	var active struct {
		Intents []message `json:"intents"`
	}
	if err := m.call(ctx, "/coordination/active", nil, session, &active); err != nil {
		return nil, err
	}
	file := sessionFile("seen", session, ".json")
	var seen []string
	if b, err := os.ReadFile(file); err == nil {
		_ = json.Unmarshal(b, &seen)
	}
	var fresh []message
	for _, msg := range active.Intents {
		// A stuck notice is advice for the next prompt. Leave it unseen for
		// the hook even when --listen accepts ordinary agent messages.
		if msg.From == "memro-stuck" && !msg.FromPerson {
			continue
		}
		if msg.Address == "inbox/"+session && (msg.FromPerson || anyone) && !slices.Contains(seen, msg.ID) {
			fresh = append(fresh, msg)
			seen = append(seen, msg.ID)
		}
	}
	if len(fresh) > 0 {
		// Messages expire within two hours, so the newest 200 ids are plenty.
		seen = seen[max(0, len(seen)-200):]
		b, _ := json.Marshal(seen)
		_ = os.MkdirAll(memroDir("hooks"), 0o755)
		_ = os.WriteFile(file, b, 0o644)
	}
	var receipts []string
	for _, msg := range fresh {
		if msg.ReceiptRequested && msg.ID != "" {
			receipts = append(receipts, msg.ID)
		}
	}
	if len(receipts) > 0 {
		// A failed receipt never discards an incoming turn or grants approval.
		delivery, cancel := context.WithTimeout(ctx, 750*time.Millisecond)
		defer cancel()
		for len(receipts) > 0 && delivery.Err() == nil {
			n := min(len(receipts), 50)
			_ = m.call(delivery, "/coordination/message-receipts", map[string]any{"ids": receipts[:n]}, session, nil)
			receipts = receipts[n:]
		}
	}
	return fresh, nil
}

// sharesActivity reports whether the account turned on activity sharing; off
// (or unknown) means nothing about what the agent does leaves this machine.
func (m *memro) sharesActivity(ctx context.Context) bool {
	var s struct {
		ShareActivity bool `json:"share_activity"`
	}
	return m.call(ctx, "/coordination/settings", nil, "", &s) == nil && s.ShareActivity
}

type activityLine struct {
	Session   string `json:"session"`
	TaskID    string `json:"task_id,omitempty"`
	AttemptID string `json:"attempt_id,omitempty"`
	Kind      string `json:"kind"` // "step" or "message"
	Text      string `json:"text"`
}

// activity batches what a run's agent does and says, and sends it every 2 s
// while the account shares activity.
type activity struct {
	limit             int
	m                 *memro
	taskID, attemptID string
	mu                sync.Mutex
	pending           []activityLine
	off               bool // the server refused: sharing was turned off
}

func (a *activity) add(kind, text string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.off || len(a.pending) > a.limit {
		return
	}
	if len(a.pending) == a.limit {
		kind, text = "message", truncated
	}
	a.pending = append(a.pending, activityLine{TaskID: a.taskID, AttemptID: a.attemptID, Kind: kind, Text: limitText(redactTask(text), 2000)})
}

// flush sends what's pending as session, in batches the server accepts.
func (a *activity) flush(ctx context.Context, session string) {
	a.mu.Lock()
	lines := a.pending
	a.pending = nil
	a.mu.Unlock()
	for len(lines) > 0 {
		n := min(len(lines), 50)
		for i := range lines[:n] {
			lines[i].Session = session
		}
		err := a.m.call(ctx, "/coordination/activity", map[string]any{"activity": lines[:n]}, session, nil)
		if err != nil && strings.Contains(err.Error(), ": 403") {
			a.mu.Lock()
			a.off, a.pending = true, nil
			a.mu.Unlock()
			return
		}
		lines = lines[n:]
	}
}
