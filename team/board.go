// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"errors"
	"regexp"
)

var proofLabel = regexp.MustCompile("^(pr|commit|test)-[a-zA-Z0-9_-]{1,48}$")

// The caller holds gateway.mu. Never serve uncommitted state.
func (g *gateway) record(m *member, action, id string) error {
	b := g.board
	if b == nil {
		return nil
	}
	if b.failed {
		return unavailable
	}
	e := event{At: g.now().UTC(), Person: "host", Device: "host", Action: action, Task: id}
	if m != nil {
		e.Person = m.person
		e.Device = m.name
	}
	next := b.boardState
	next.History = append(b.History[:len(b.History):len(b.History)], e)
	if n := len(next.History); n > 256 {
		next.History = next.History[n-256:]
	}
	if b.persist != nil {
		if err := b.persist(next); err != nil {
			// Only pairing stages the entire change before record. Other
			// callers may already have changed rows or revoked access.
			var untouched beforeReplace
			if action == "paired" && errors.As(err, &untouched) {
				return pairNotSaved
			}
			b.failed = true
			return errors.New("team checkpoint failed; stop and check the host")
		}
	}
	b.History = next.History
	return nil
}

func (g *gateway) effective(t ticket) (progress, reservation) {
	b := g.board
	r := b.Rows[t.ID]
	if b.Suspended[r.Owner] && r.Stage == "ready" {
		r.Stage = "blocked"
		return r, reservation{}
	}
	for _, dep := range t.After {
		if b.Rows[dep].Stage != "done" {
			r.Stage = "blocked"
			return r, reservation{}
		}
	}
	x := b.running[t.ID]
	if x.device != nil && g.now().Before(x.until) && g.now().Before(x.device.until) {
		r.Stage = "working"
		return r, x
	}
	return r, reservation{}
}

func (g *gateway) leave(m *member) {
	if g.board == nil {
		return
	}
	for id, x := range g.board.running {
		if x.device == m {
			delete(g.board.running, id)
		}
	}
}

func result(text string) (reply, error) { return reply{Result: text}, nil }

// Host authority is represented only by a nil member supplied locally.
// The wire protocol has no field for the acting person or role.
func (g *gateway) boardCommand(m *member, op operation) (reply, error) {
	b := g.board
	if b == nil {
		return result("board disabled")
	}
	if b.failed || g.closed {
		return reply{}, unavailable
	}
	switch op.Action {
	case "board", "coverage", "network", "activity":
		if op.Path != "" || op.Revision != 0 || op.Ref != "" {
			return result("invalid")
		}
		return reply{Result: op.Action, View: g.view(op.Action)}, nil
	}
	for _, t := range b.Plan.Tasks {
		if t.ID == op.Path {
			return g.change(m, t, op)
		}
	}
	return result("unknown ticket")
}

func (g *gateway) change(m *member, t ticket, op operation) (reply, error) {
	b := g.board
	r, x := g.effective(t)
	if op.Revision != r.Revision {
		return result("stale revision")
	}
	if op.Ref != "" && op.Action != "assign" && op.Action != "submit" {
		return result("invalid")
	}
	worker := m != nil && m.person == r.Owner && b.Plan.People[m.person] == "worker"
	switch op.Action {
	case "assign":
		if m != nil || b.Suspended[op.Ref] || b.Plan.People[op.Ref] != "worker" || r.Stage != "ready" && r.Stage != "blocked" {
			return result("assignment denied")
		}
		r.Owner = op.Ref
		r.Stage = "ready"
	case "approve", "changes":
		if m != nil && (b.Plan.People[m.person] != "reviewer" || r.Owner == m.person) {
			return result("review denied")
		}
		if r.Stage != "review" {
			return result("not in review")
		}
		r.Stage = "done"
		if op.Action == "changes" {
			r.Stage = "ready"
			r.Evidence = ""
		}
	case "start", "renew":
		if !worker {
			return result("not assigned")
		}
		if op.Action == "start" && r.Stage != "ready" || op.Action == "renew" && x.device != m {
			return result("not ready on this device")
		}
		grant, err := g.claimOperation(m, operation{Action: "claim", Path: t.Path})
		if err != nil || grant.Result != "granted" {
			return grant, err
		}
		b.running[t.ID] = reservation{m, grant.Claims[0].Until}
		if op.Action == "renew" {
			grant.Revision = r.Revision
			return grant, nil
		}
		r.Revision++
		b.Rows[t.ID] = r
		if err := g.record(m, "start", t.ID); err != nil {
			g.claimOperation(m, operation{Action: "release", Path: t.Path})
			return reply{}, err
		}
		grant.Revision = r.Revision
		return grant, nil
	case "pause", "submit":
		if !worker || x.device != m {
			return result("no live assignment")
		}
		if op.Action == "submit" && !proofLabel.MatchString(op.Ref) {
			return result("expected pr-, test- or commit- reference")
		}
		released, err := g.claimOperation(m, operation{Action: "release", Path: t.Path})
		if err != nil || released.Result != "released" {
			return reply{}, unavailable
		}
		delete(b.running, t.ID)
		if !g.now().Before(x.until) || !g.now().Before(m.until) {
			return reply{}, unavailable
		}
		r.Stage = "ready"
		if op.Action == "submit" {
			r.Stage = "review"
			r.Evidence = op.Ref
		}
	default:
		return result("invalid")
	}
	r.Revision++
	b.Rows[t.ID] = r
	action := op.Action
	if action == "assign" {
		action += " to " + r.Owner
	}
	if err := g.record(m, action, t.ID); err != nil {
		return reply{}, err
	}
	return reply{Result: "updated", Revision: r.Revision}, nil
}
