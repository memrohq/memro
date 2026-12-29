// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
)

type TaskSuggestion struct {
	Session   string   `json:"session"`
	Machine   string   `json:"machine"`
	Tool      string   `json:"tool"`
	Remaining *float64 `json:"remaining_quota_percent"`
}

type suggestionStatus struct {
	State, Machine, Tool, Repo string
	Parent                     string `json:"parent_session"`
	Event                      int64  `json:"event_at_ms"`
	Quota                      struct {
		Used  *float64   `json:"used_percent"`
		Reset *time.Time `json:"resets_at"`
	} `json:"quota"`
}

type suggestionRow struct {
	session, repo, parent string
	status                suggestionStatus
}

// TaskSuggestions is advisory. Project presence and the team's task attempts
// can live in different scopes. Never infer availability from a file lease.
func (s *Store) TaskSuggestions(ctx context.Context, taskScope, scope, repo string, t *Task, details bool) ([]TaskSuggestion, error) {
	if (t.State != "queued" && t.State != "ready") || repo == "" {
		return []TaskSuggestion{}, nil
	}
	rows, err := s.Pool.Query(ctx, `WITH live AS (
 SELECT holder_session AS session,repo_id,'' AS parent,status FROM coordination_leases
 WHERE scope_key=$1 AND released_at IS NULL AND expires_at>now() AND resource='agents/'||holder_session
 UNION ALL
 SELECT session,repo_id,parent_session,status FROM coordination_presence
 WHERE scope_key=$1 AND updated_at>now()-$2::interval AND resource='agents/'||session
 )
 SELECT session,coalesce(repo_id,''),coalesce(parent,''),status FROM live
 WHERE NOT EXISTS (SELECT 1 FROM coordination_tasks t JOIN coordination_task_attempts a ON a.id=t.current_attempt_id
 WHERE t.scope_key=$3 AND a.status='current' AND a.lease_expires_at>now() AND a.session=live.session)`, scope, PresenceFresh, taskScope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var live []suggestionRow
	for rows.Next() {
		var r suggestionRow
		var raw []byte
		if err := rows.Scan(&r.session, &r.repo, &r.parent, &raw); err != nil {
			return nil, err
		}
		if json.Unmarshal(raw, &r.status) != nil {
			r.status = suggestionStatus{}
		}
		if !details {
			r.status.Quota.Used, r.status.Quota.Reset, r.status.Repo = nil, nil, ""
		}
		live = append(live, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var workers []CoordinationWorker
	if len(t.Requires.Repos) > 0 || t.Requires.CanCommit != nil {
		workers, err = s.ListWorkers(ctx, taskScope)
		if err != nil {
			return nil, err
		}
	}
	return rankSuggestions(t, repo, live, workers, details, time.Now()), nil
}

func rankSuggestions(t *Task, repo string, live []suggestionRow, workers []CoordinationWorker, details bool, now time.Time) []TaskSuggestion {
	// A session may have both a direct lease and a synced copy. Compare event
	// times before filtering so an old idle copy cannot mask newer activity.
	latest := map[string]suggestionRow{}
	skip := map[string]bool{}
	for _, r := range live {
		st := r.status
		prev, seen := latest[r.session]
		if r.parent != "" || st.Parent != "" || st.Event <= 0 ||
			strings.TrimSpace(st.Machine) == "" || strings.ContainsFunc(st.Machine, unicode.IsControl) ||
			strings.ContainsFunc(r.session, unicode.IsControl) || (seen && prev.status.Machine != st.Machine) {
			skip[r.session] = true
		}
		if seen && prev.status.Event == st.Event && !reflect.DeepEqual(prev, r) {
			skip[r.session] = true
		}
		if !seen || st.Event > prev.status.Event {
			latest[r.session] = r
		}
	}
	out := []TaskSuggestion{}
	for session, r := range latest {
		st := r.status
		age := now.Sub(time.UnixMilli(st.Event))
		if skip[session] || session == t.Assignee || st.State != "idle" || age > 10*time.Minute || age < -maxStatusSkew {
			continue
		}
		if NormalizeRepoID(r.repo) != repo && (!details || isRepoHash(repo) || !strings.EqualFold(st.Repo, repo)) {
			continue
		}
		if (st.Tool != "codex" && st.Tool != "claude-code") || !strings.HasPrefix(session, st.Tool+":") || len(session) <= len(st.Tool)+1 {
			continue
		}
		kind := strings.TrimSuffix(st.Tool, "-code")
		if (t.Machine != nil && *t.Machine != st.Machine) ||
			(t.Requires.Tool != nil && *t.Requires.Tool != kind) ||
			(strings.HasPrefix(t.Assignee, "any:") && t.Assignee != "any:"+kind) {
			continue
		}
		if !suggestionCapable(t.Requires, workers, st.Machine, kind) {
			continue
		}
		candidate := TaskSuggestion{Session: session, Machine: st.Machine, Tool: kind}
		q := st.Quota
		if details && q.Used != nil && *q.Used >= 0 && *q.Used <= 100 && (q.Reset == nil || q.Reset.After(now)) {
			remaining := 100 - *q.Used
			if remaining <= workerDrainThresholdPercent {
				continue
			}
			candidate.Remaining = &remaining
		}
		out = append(out, candidate)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if (a.Remaining == nil) != (b.Remaining == nil) {
			return a.Remaining != nil
		}
		if a.Remaining != nil && *a.Remaining != *b.Remaining {
			return *a.Remaining > *b.Remaining
		}
		return a.Session < b.Session
	})
	return out[:min(3, len(out))]
}

func suggestionCapable(req TaskRequirements, workers []CoordinationWorker, machine, kind string) bool {
	if len(req.Repos) == 0 && req.CanCommit == nil {
		return true
	}
	for _, w := range workers {
		if w.Machine != machine || w.SlotsFree <= 0 || slices.ContainsFunc(req.Repos, func(repo string) bool { return !slices.Contains(w.Repos, repo) }) {
			continue
		}
		for _, tool := range w.Tools {
			if tool.Kind == kind && (req.CanCommit == nil || *req.CanCommit == tool.CanCommit) {
				return true
			}
		}
	}
	return false
}
