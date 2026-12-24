// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Stuck is advice, never a change to a lease, task or agent state.
type Stuck struct {
	Kind          string     `json:"kind"`
	Sessions      []string   `json:"sessions"`
	Waits         []WaitEdge `json:"waits,omitempty"`
	Tasks         []string   `json:"tasks,omitempty"`
	Since         time.Time  `json:"since"`
	NeedsHuman    bool       `json:"needs_human,omitempty"`
	Message       string     `json:"message"`
	WaitingReason string     `json:"waiting_reason,omitempty"`
}

type WaitEdge struct {
	Waiter   string `json:"waiter"`
	Holder   string `json:"holder"`
	Resource string `json:"resource"`
	Local    bool   `json:"local,omitempty"`
}

type agentState struct {
	State  string    `json:"state"`
	Since  time.Time `json:"state_since"`
	Reason string    `json:"waiting_reason"`
}

type stuckTask struct {
	id, session, state string
	after              []string
	since              time.Time
}

func minutesEnv(name string, fallback int) time.Duration {
	n, err := strconv.Atoi(os.Getenv(name))
	if err != nil || n <= 0 || n > int((1<<63-1)/time.Minute) {
		n = fallback
	}
	return time.Duration(n) * time.Minute
}

// Both graphs use strongly connected components. A chain into a cycle isn't
// itself deadlocked. Report each component once, even with many paths through it.
func cycles(graph map[string][]string) [][]string {
	var result [][]string
	var stack []string
	index, low := map[string]int{}, map[string]int{}
	onStack := map[string]bool{}
	var visit func(string)
	visit = func(v string) {
		index[v] = len(index) + 1
		low[v] = index[v]
		stack = append(stack, v)
		onStack[v] = true
		for _, w := range graph[v] {
			if index[w] == 0 {
				visit(w)
				low[v] = min(low[v], low[w])
			} else if onStack[w] {
				low[v] = min(low[v], index[w])
			}
		}
		if low[v] != index[v] {
			return
		}
		var group []string
		for {
			w := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			delete(onStack, w)
			group = append(group, w)
			if w == v {
				break
			}
		}
		if len(group) > 1 || slices.Contains(graph[v], v) {
			slices.Sort(group)
			result = append(result, group)
		}
	}
	for v := range graph {
		if index[v] == 0 {
			visit(v)
		}
	}
	return result
}

// Only an observed wait against a still-live blocker forms an edge. In
// particular, another checkout editing the same path is not evidence of a wait.
func detectStuck(now time.Time, leases []Lease, presence []Presence, intents []Intent, events []CoordinationEvent, tasks []stuckTask) []Stuck {
	idle := minutesEnv("MEMRO_STUCK_HOLD_MINUTES", 15)
	unanswered := minutesEnv("MEMRO_STUCK_QUESTION_MINUTES", 10)
	states := map[string]agentState{}
	type hold struct {
		session, resource string
		local             bool
		since             time.Time
	}
	holds := map[string][]hold{}
	add := func(session, resource string, since time.Time, status json.RawMessage, local bool) {
		if resource == "agents/"+session {
			var st agentState
			if json.Unmarshal(status, &st) == nil && st.Since.After(states[session].Since) {
				states[session] = st
			}
		} else if !strings.HasPrefix(resource, "agents/") && !strings.HasPrefix(resource, "plans/") {
			holds[session] = append(holds[session], hold{session, resource, local, since})
		}
	}
	for _, l := range leases {
		add(l.HolderSession, l.Resource, l.CreatedAt, l.Status, false)
	}
	for _, p := range presence {
		add(p.Session, p.Resource, p.Since, p.Status, true)
	}
	shared := map[string][]hold{}
	for _, i := range intents {
		if i.Mode == "shared" {
			shared[i.Resource] = append(shared[i.Resource], hold{i.Session, i.Resource, false, i.CreatedAt})
		}
	}
	edges := map[WaitEdge]pendingWait{}
	for _, e := range events {
		if e.Holder == "" || (e.Outcome != "waiting" && e.Outcome != "deny" && e.Outcome != "claim-blocked") {
			continue
		}
		blockers := holds[e.Holder]
		if e.Detail == "shared" {
			// An exclusive request needs every shared holder to release.
			blockers = shared[e.Resource]
		}
		for _, h := range blockers {
			if h.session == e.Session || h.since.After(e.At) {
				continue
			}
			if h.resource != e.Resource && !overlappingPaths(e.Resource, h.resource) {
				continue
			}
			edge := WaitEdge{e.Session, h.session, h.resource, h.local}
			if previous, ok := edges[edge]; !ok || e.At.Before(previous.since) {
				edges[edge] = pendingWait{held: h.since, since: e.At}
			}
		}
	}
	out := waitFindings(edges, tasks)
	for e, wait := range edges {
		st := states[e.Holder]
		if (st.State == "idle" || st.State == "waiting_for_you") && !st.Since.IsZero() && now.Sub(st.Since) >= idle {
			out = append(out, holdAdvice(Stuck{Kind: "idle_hold", Sessions: []string{e.Waiter, e.Holder}, Waits: []WaitEdge{e}, Since: st.Since}))
		} else if !wait.since.IsZero() && now.Sub(wait.since) >= longWait {
			out = append(out, Stuck{Kind: "long_wait", Sessions: []string{e.Waiter, e.Holder}, Waits: []WaitEdge{e}, Since: wait.since,
				Message: fmt.Sprintf("%s has waited at least one minute for %s held by %s. Ask a person to review the wait.", e.Waiter, e.Resource, e.Holder)})
		}
	}

	taskItems, asked := taskFindings(now, unanswered, tasks)
	out = append(out, taskItems...)
	for session, st := range states {
		if !asked[session] && st.State == "waiting_for_you" && st.Reason != "conflict" && st.Reason != "spend_cap" && !st.Since.IsZero() && now.Sub(st.Since) >= unanswered {
			out = append(out, questionAdvice(session, "", st.Since))
		}
	}
	slices.SortFunc(out, func(a, b Stuck) int { return strings.Compare(a.Message, b.Message) })
	return out
}

func taskFindings(now time.Time, unanswered time.Duration, tasks []stuckTask) ([]Stuck, map[string]bool) {
	var out []Stuck
	deps := map[string][]string{}
	live := map[string]stuckTask{}
	asked := map[string]bool{}
	for _, t := range tasks {
		switch t.state {
		case "completed", "cancelled", "failed":
			continue
		}
		live[t.id] = t
		if (t.state == "waiting_for_input" || t.state == "review_required") && !t.since.IsZero() && now.Sub(t.since) >= unanswered {
			out = append(out, questionAdvice(t.session, t.id, t.since))
			asked[t.session] = true
		}
	}
	for _, t := range live {
		for _, d := range t.after {
			if _, ok := live[d]; ok {
				deps[t.id] = append(deps[t.id], d)
			}
		}
	}
	for _, group := range cycles(deps) {
		item := Stuck{Kind: "task_cycle", Tasks: group, Sessions: []string{}}
		var lines []string
		for _, id := range group {
			t := live[id]
			if t.since.After(item.Since) {
				item.Since = t.since
			}
			if t.session != "" {
				item.Sessions = append(item.Sessions, t.session)
			}
			for _, d := range deps[id] {
				if _, inside := slices.BinarySearch(group, d); inside {
					lines = append(lines, fmt.Sprintf("%s waits for %s", t.label(), live[d].label()))
				}
			}
		}
		slices.Sort(item.Sessions)
		item.Sessions = slices.Compact(item.Sessions)
		item.Message = "Task dependency cycle. " + strings.Join(lines, ". ") + ". Ask the owner of " + group[0] + " to review its dependencies."
		if owner := live[group[0]].session; owner != "" {
			item.Message += " Coordinate with memro send " + commandArg(owner, "SESSION") + " \"Can you review the dependency?\"."
		}
		out = append(out, item)
	}
	return out, asked
}

func (t stuckTask) label() string {
	if t.session == "" {
		return t.id
	}
	return t.id + " (" + t.session + ")"
}

func overlappingPaths(a, b string) bool {
	return !strings.Contains(a, "://") && !strings.Contains(b, "://") &&
		(strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/"))
}

// Use a placeholder in sample commands when a name contains shell syntax.
var simpleArgument = regexp.MustCompile(`^[a-zA-Z0-9_./:@][a-zA-Z0-9_./:@-]*$`)

func commandArg(value, placeholder string) string {
	if simpleArgument.MatchString(value) {
		return value
	}
	return placeholder
}

func holdAdvice(item Stuck) Stuck {
	slices.SortFunc(item.Waits, func(a, b WaitEdge) int {
		if a.Waiter != b.Waiter {
			return strings.Compare(a.Waiter, b.Waiter)
		}
		if a.Holder != b.Holder {
			return strings.Compare(a.Holder, b.Holder)
		}
		return strings.Compare(a.Resource, b.Resource)
	})
	var lines []string
	for _, e := range item.Waits {
		lines = append(lines, fmt.Sprintf("%s waits for %s held by %s.", e.Waiter, e.Resource, e.Holder))
	}
	first := item.Waits[0]
	title := "Wait cycle. "
	if item.Kind == "idle_hold" {
		title = "Inactive holder. "
	}
	holder := commandArg(first.Holder, "SESSION")
	item.Message = title + strings.Join(lines, " ") + fmt.Sprintf(" Ask %s to release %s when safe with memro send %s \"Can you release the hold?\".", first.Holder, first.Resource, holder)
	if first.Local {
		item.Message += " The local hold clears when the holder finishes editing."
	} else {
		item.Message += fmt.Sprintf(" The holder can run memro unclaim %s --from %s.", commandArg(first.Resource, "RESOURCE"), holder)
	}
	return item
}

func questionAdvice(session, task string, since time.Time) Stuck {
	item := Stuck{Kind: "unanswered", Since: since, NeedsHuman: true, Sessions: []string{}}
	who := session
	if session != "" {
		item.Sessions = append(item.Sessions, session)
	}
	if task != "" {
		item.Tasks = []string{task}
		who = "Task " + task
	}
	item.Message = who + " is still waiting for a human reply. Review the question or approval in the original session."
	if session != "" {
		item.Message += " Contact the agent with memro send " + commandArg(session, "SESSION") + " \"Your message\"."
	}
	return item
}
