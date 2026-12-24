// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"fmt"
	"slices"
	"strings"
	"time"
)

// A wait is fresh for two minutes (waitWindow). The clock starts at the
// first refusal in the current episode, never at the holder's acquisition.
const longWait = time.Minute

type pendingWait struct {
	held, since time.Time
}

// recentWaits reads newest first within each (session, resource). A
// successful retry or a different blocker ends the previous episode.
func pendingEvents(events []CoordinationEvent) []CoordinationEvent {
	out := events[:0]
	for len(events) > 0 {
		first := events[0]
		current := true
		for len(events) > 0 && events[0].Session == first.Session && events[0].Resource == first.Resource {
			e := events[0]
			events = events[1:]
			if e.Outcome == "waited" || e.Holder != first.Holder || e.Detail != first.Detail {
				current = false
			}
			if current {
				out = append(out, e)
			}
		}
	}
	return out
}

type taskWait struct{ from, to stuckTask }

func (w taskWait) reason() string {
	return fmt.Sprintf("%s waits for %s.", w.from.label(), w.to.label())
}

// Task-only cycles (including unassigned tasks) remain in taskFindings.
// Add named dependencies to the same session graph as confirmed blockers.
// A chain entering a cycle does not make its upstream waiter a participant.
func waitFindings(edges map[WaitEdge]pendingWait, tasks []stuckTask) []Stuck {
	if len(edges) == 0 {
		return nil
	}
	graph := map[string][]string{}
	files := map[string][]WaitEdge{}
	for e := range edges {
		graph[e.Waiter] = append(graph[e.Waiter], e.Holder)
		files[e.Waiter] = append(files[e.Waiter], e)
	}
	live := map[string]stuckTask{}
	for _, t := range tasks {
		switch t.state {
		case "completed", "failed", "cancelled":
			continue
		}
		live[t.id] = t
	}
	deps := map[string][]taskWait{}
	for _, t := range live {
		if t.session == "" || (t.state != "queued" && t.state != "blocked") {
			continue
		}
		for _, id := range t.after {
			d := live[id]
			if d.session == "" || d.session == t.session {
				continue
			}
			graph[t.session] = append(graph[t.session], d.session)
			deps[t.session] = append(deps[t.session], taskWait{t, d})
		}
	}

	var out []Stuck
	for _, group := range cycles(graph) {
		item := Stuck{Kind: "wait_cycle", Sessions: group}
		var reasons []string
		for _, v := range group {
			for _, e := range files[v] {
				if _, ok := slices.BinarySearch(group, e.Holder); !ok {
					continue
				}
				item.Waits = append(item.Waits, e)
				if edges[e].held.After(item.Since) {
					item.Since = edges[e].held
				}
				delete(edges, e) // suppress duplicate idle and long-wait findings
			}
			for _, w := range deps[v] {
				if _, ok := slices.BinarySearch(group, w.to.session); !ok {
					continue
				}
				item.Tasks = append(item.Tasks, w.from.id, w.to.id)
				reasons = append(reasons, w.reason())
				if w.from.since.After(item.Since) {
					item.Since = w.from.since
				}
			}
		}
		if len(item.Waits) == 0 {
			continue
		}
		item = holdAdvice(item)
		if len(reasons) > 0 {
			slices.Sort(item.Tasks)
			item.Tasks = slices.Compact(item.Tasks)
			slices.Sort(reasons)
			item.Message += " " + strings.Join(reasons, " ")
		}
		out = append(out, item)
	}
	return out
}
