// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"slices"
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
	PRCount   int            `json:"pr_count"`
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

// Summary and team throughput share the exact same notice sources and URL validation.
const validPRNotices = `WITH notices AS (
		SELECT session, agent_id, resource, intent, created_at AS at FROM coordination_intents
		WHERE scope_key=$1 AND resource LIKE 'inbox/memro-pr/%' AND created_at BETWEEN $2 AND $3
		UNION ALL
		SELECT holder_session, holder_agent_id, resource, intent, created_at FROM coordination_leases
		WHERE scope_key=$1 AND resource LIKE 'inbox/memro-pr/%' AND created_at BETWEEN $2 AND $3
		UNION ALL
		SELECT session, '' AS agent_id, resource, intent, since FROM coordination_presence
		WHERE scope_key=$1 AND resource LIKE 'inbox/memro-pr/%' AND since BETWEEN $2 AND $3
			AND updated_at > NOW() - $4::interval
	), valid AS (
		SELECT session, agent_id, intent, at, CASE WHEN intent LIKE 'updated %' THEN resource END AS revision
		FROM notices
		WHERE intent ~ '^(opened|updated|merged) https://github[.]com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]*$'
	)`

func (s *Store) CoordinationSummary(ctx context.Context, scope string, since time.Time) (*CoordinationSummary, error) {
	out := &CoordinationSummary{Since: since, Until: time.Now().UTC(), PRs: []SummaryPR{}, Agents: []SummaryAgent{}, Waiting: []SummaryAgent{},
		Tasks: SummaryTasks{Counts: map[string]int{}, Problems: []SummaryTaskNote{}}, Conflicts: map[string]int{}, Spend: SummarySpend{ByAgent: []AgentSpend{}}}

	// CLI hooks post intents, including their revision fingerprint in the
	// resource. Keep expired inbox notices for the requested period, legacy
	// claims, and fresh local syncs. A mirrored notice is still one change.
	// Filter before limiting so arbitrary inbox text cannot displace a PR.
	rows, err := s.Pool.Query(ctx, validPRNotices+`, changes AS (
		SELECT DISTINCT ON (intent, revision) session, intent, at, revision FROM valid
		ORDER BY intent, revision, at, session
	)
	SELECT session, intent, at, COUNT(*) OVER () FROM changes
	ORDER BY at DESC, intent DESC, revision DESC LIMIT $5`, scope, since, out.Until, PresenceFresh, summaryListLimit)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var p SummaryPR
		var intent string
		if err := rows.Scan(&p.Session, &intent, &p.At, &out.PRCount); err != nil {
			rows.Close()
			return nil, err
		}
		p.Action, p.URL, _ = strings.Cut(intent, " ")
		out.PRs = append(out.PRs, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	slices.Reverse(out.PRs) // show the newest page in chronological order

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
