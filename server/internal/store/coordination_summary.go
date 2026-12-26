// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"
)

// CoordinationSummary is one account of what agents did in a period (#294):
// PRs, tests, tasks, conflicts, what still waits for a person, and cost.
type CoordinationSummary struct {
	Since     time.Time      `json:"since"`
	Until     time.Time      `json:"until"`
	PRs       []SummaryPR    `json:"prs"`
	Agents    []SummaryAgent `json:"agents"`
	Tasks     SummaryTasks   `json:"tasks"`
	Conflicts map[string]int `json:"conflicts"`
	Waiting   []SummaryAgent `json:"waiting_for_you"`
	Spend     SummarySpend   `json:"spend"`
}

type SummaryPR struct {
	Action  string    `json:"action"`
	URL     string    `json:"url"`
	Session string    `json:"session"`
	At      time.Time `json:"at"`
}

type SummaryAgent struct {
	Session string          `json:"session"`
	Machine string          `json:"machine,omitempty"`
	State   string          `json:"state,omitempty"`
	Task    string          `json:"task,omitempty"`
	Summary string          `json:"summary,omitempty"`
	Tests   json.RawMessage `json:"tests,omitempty"`
	At      time.Time       `json:"at"`
}

type SummaryTasks struct {
	Counts   map[string]int    `json:"counts"`
	Problems []SummaryTaskNote `json:"problems"`
}

type SummaryTaskNote struct {
	TaskID string    `json:"task_id"`
	Title  string    `json:"title"`
	Event  string    `json:"event"`
	State  string    `json:"state"`
	Note   string    `json:"note,omitempty"`
	At     time.Time `json:"at"`
}

type SummarySpend struct {
	TotalUSD float64      `json:"total_usd"`
	ByAgent  []AgentSpend `json:"by_agent"`
}

// summaryProblemStates are task outcomes a person should read about.
var summaryProblemStates = map[string]bool{"failed": true, "needs_attention": true, "blocked": true, "changes_requested": true}

var summaryConflictOutcomes = []string{"deny", "waited", "warn", "claim-blocked", "git-deny", "commit-deny", "wip-commit-refused", "push-overlap-warned", "shared-edit"}

const summaryListLimit = 100

func (s *Store) CoordinationSummary(ctx context.Context, scope string, since time.Time) (*CoordinationSummary, error) {
	out := &CoordinationSummary{Since: since, Until: time.Now().UTC(), PRs: []SummaryPR{}, Agents: []SummaryAgent{}, Waiting: []SummaryAgent{},
		Tasks: SummaryTasks{Counts: map[string]int{}, Problems: []SummaryTaskNote{}}, Conflicts: map[string]int{}, Spend: SummarySpend{ByAgent: []AgentSpend{}}}

	// PR notices are inbox claims "<action> <url>" (cli/src/pr-events.js);
	// local machines sync theirs as presence rows.
	seen := map[string]bool{}
	addPR := func(session, intent string, at time.Time) {
		action, url, ok := strings.Cut(intent, " ")
		if !ok || !strings.HasPrefix(url, "https://github.com/") || seen[action+" "+url] || len(out.PRs) >= summaryListLimit {
			return
		}
		seen[action+" "+url] = true
		out.PRs = append(out.PRs, SummaryPR{Action: action, URL: url, Session: session, At: at})
	}
	rows, err := s.Pool.Query(ctx, `SELECT holder_session, intent, created_at FROM coordination_leases
		WHERE scope_key=$1 AND resource LIKE 'inbox/memro-pr/%' AND created_at >= $2 ORDER BY created_at`, scope, since)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var session, intent string
		var at time.Time
		if err := rows.Scan(&session, &intent, &at); err != nil {
			rows.Close()
			return nil, err
		}
		addPR(session, intent, at)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Agents: the latest status of every session active in the period.
	leases, err := s.RecentAgentLeases(ctx, scope)
	if err != nil {
		return nil, err
	}
	presence, err := s.FreshPresence(ctx, scope, "")
	if err != nil {
		return nil, err
	}
	agents := map[string]SummaryAgent{}
	addAgent := func(session, machine string, raw json.RawMessage, at time.Time, live bool) {
		if at.Before(since) {
			return
		}
		if prev, ok := agents[session]; ok && !prev.At.Before(at) {
			return
		}
		var st struct {
			State   string `json:"state"`
			Task    string `json:"task"`
			Summary string `json:"summary"`
			Machine string `json:"machine"`
			Results struct {
				Tests json.RawMessage `json:"tests"`
			} `json:"results"`
		}
		_ = json.Unmarshal(raw, &st)
		if machine == "" {
			machine = st.Machine
		}
		a := SummaryAgent{Session: session, Machine: machine, State: st.State, Task: st.Task, Summary: st.Summary, At: at}
		if len(st.Results.Tests) > 0 && string(st.Results.Tests) != "null" {
			a.Tests = st.Results.Tests
		}
		if !live && a.State == "waiting_for_you" {
			a.State = "stopped"
		}
		agents[session] = a
	}
	for _, l := range leases {
		at := l.HeartbeatAt
		if l.ReleasedAt != nil {
			at = *l.ReleasedAt
		}
		addAgent(strings.TrimPrefix(l.Resource, "agents/"), "", l.Status, at, l.ReleasedAt == nil && l.ExpiresAt.After(time.Now()))
	}
	for _, p := range presence {
		if strings.HasPrefix(p.Resource, "inbox/memro-pr/") && !p.Since.Before(since) {
			addPR(p.Session, p.Intent, p.Since)
		}
		if strings.HasPrefix(p.Resource, "agents/") {
			addAgent(strings.TrimPrefix(p.Resource, "agents/"), p.Machine, p.Status, p.UpdatedAt, true)
		}
	}
	for _, a := range agents {
		out.Agents = append(out.Agents, a)
		if a.State == "waiting_for_you" {
			out.Waiting = append(out.Waiting, a)
		}
	}
	byRecent := func(list []SummaryAgent) {
		sort.Slice(list, func(i, j int) bool { return list[i].At.After(list[j].At) })
	}
	byRecent(out.Agents)
	byRecent(out.Waiting)
	if len(out.Agents) > summaryListLimit {
		out.Agents = out.Agents[:summaryListLimit]
	}

	// Tasks: every state a task reached, and why the bad ones got there.
	rows, err = s.Pool.Query(ctx, `SELECT e.task_id, t.title, e.event_type, COALESCE(e.to_state,''), COALESCE(e.note,''), e.occurred_at
		FROM coordination_task_events e JOIN coordination_tasks t ON t.id = e.task_id
		WHERE e.scope_key=$1 AND e.occurred_at >= $2 ORDER BY e.occurred_at`, scope, since)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var n SummaryTaskNote
		if err := rows.Scan(&n.TaskID, &n.Title, &n.Event, &n.State, &n.Note, &n.At); err != nil {
			rows.Close()
			return nil, err
		}
		if n.Event == "recovered" && n.State == "ready" {
			out.Tasks.Counts["retried"]++
		} else if n.State != "" {
			out.Tasks.Counts[n.State]++
		}
		if summaryProblemStates[n.State] && len(out.Tasks.Problems) < summaryListLimit {
			out.Tasks.Problems = append(out.Tasks.Problems, n)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Conflicts caught: hook outcomes that stopped or warned an agent, not
	// diagnostics such as hook-done or unavailable.
	rows, err = s.Pool.Query(ctx, `SELECT outcome, COUNT(*) FROM coordination_events
		WHERE scope_key=$1 AND created_at >= $2 AND outcome = ANY($3) GROUP BY outcome`, scope, since, summaryConflictOutcomes)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var outcome string
		var n int
		if err := rows.Scan(&outcome, &n); err != nil {
			rows.Close()
			return nil, err
		}
		out.Conflicts[outcome] = n
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	if err := s.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(amount_usd),0)::float8 FROM coordination_spend_events WHERE scope_key=$1 AND NOT reserved AND created_at >= $2`, scope, since).Scan(&out.Spend.TotalUSD); err != nil {
		return nil, err
	}
	byAgent, err := spendGroup(ctx, s, scope, since, "agent_id")
	if err != nil {
		return nil, err
	}
	for _, item := range byAgent {
		out.Spend.ByAgent = append(out.Spend.ByAgent, AgentSpend{item.Key, item.USD})
	}
	return out, nil
}
