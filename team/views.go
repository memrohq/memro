// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	_ "embed"
	"fmt"
	"html/template"
	"io"
	"sort"
	"strconv"
	"strings"
	"time"
)

type card struct {
	ticket
	progress
	Assignee, Due, Recovery string
	Blockers                []string
}
type lane struct {
	Name  string
	Cards []card
}
type screen struct {
	Project, Goal, At, Network string
	Lanes                      []lane
	All                        []card
	Done                       int
	Events                     []event
}

// Render from one snapshot under the gateway lock. No token, certificate,
// session ID, local path outside the plan or private coordinator row is copied.
func (g *gateway) snapshot() screen {
	b := g.board
	s := screen{Project: g.project, Goal: b.Plan.Goal, At: g.now().UTC().Format(time.RFC3339), Network: g.rosterLocked()}
	for _, name := range []string{"blocked", "ready", "working", "review", "done"} {
		s.Lanes = append(s.Lanes, lane{Name: name})
	}
	stages := make(map[string]progress, len(b.Plan.Tasks))
	for _, t := range b.Plan.Tasks {
		r, x := g.effective(t)
		stages[t.ID] = r
		c := card{ticket: t, progress: r}
		c.Assignee = r.Owner
		c.Recovery = b.recoveryNotice(t, r)
		if x.device != nil {
			c.Due = x.device.name + " until " + x.until.UTC().Format(time.RFC3339)
		}
		if r.Stage == "done" {
			s.Done++
		}
		s.All = append(s.All, c)
	}
	// Resolve prerequisites after every card has its live owner and stage.
	// The plan can list a dependent before its prerequisites.
	for i := range s.All {
		c := &s.All[i]
		if c.Stage == "blocked" {
			if b.Suspended[c.Assignee] {
				c.Blockers = append(c.Blockers, "Owner @"+c.Assignee+" is suspended. Ask the host to restore access or reassign this ticket.")
			}
			var waiting []string
			for _, id := range c.After {
				dep := stages[id]
				if dep.Stage != "done" {
					waiting = append(waiting, fmt.Sprintf("%s (@%s, %s)", id, dep.Owner, dep.Stage))
				}
			}
			if len(waiting) > 0 {
				c.Blockers = append(c.Blockers, "Waiting on "+strings.Join(waiting, ", "))
			}
		}
		for i, l := range s.Lanes {
			if l.Name == c.Stage {
				s.Lanes[i].Cards = append(l.Cards, *c)
			}
		}
	}
	for i := len(b.History) - 1; i >= 0; i-- {
		s.Events = append(s.Events, b.History[i])
	}
	var roles []string
	for name, role := range b.Plan.People {
		if b.Suspended[name] {
			role += " (suspended)"
		}
		roles = append(roles, name+" / "+role)
	}
	sort.Strings(roles)
	s.Network += "\nProject members\n" + strings.Join(roles, "\n")
	return s
}
func (g *gateway) view(tab string) string {
	s := g.snapshot()
	var text strings.Builder
	fmt.Fprintf(&text, "%s  /  %s  ·  %d/%d approved  ·  %s\n", s.Project, s.Goal, s.Done, len(s.All), s.At)
	switch tab {
	case "board":
		for _, l := range s.Lanes {
			fmt.Fprintf(&text, "\n%s (%d)\n", strings.ToUpper(l.Name), len(l.Cards))
			for _, c := range l.Cards {
				fmt.Fprintf(&text, "  %s  v%d  %s  @%s  %s\n", c.ID, c.Revision, c.Title, c.progress.Owner, c.Path)
				if len(c.Blockers) > 0 {
					for _, line := range c.Blockers {
						fmt.Fprintf(&text, "    %s\n", line)
					}
				} else if len(c.After) > 0 {
					fmt.Fprintf(&text, "    after %s\n", strings.Join(c.After, ", "))
				}
				if c.Recovery != "" {
					fmt.Fprintf(&text, "    %s\n", c.Recovery)
				}
				if c.Due != "" {
					fmt.Fprintf(&text, "    %s\n", c.Due)
				}
				if c.Evidence != "" {
					fmt.Fprintf(&text, "    evidence %s\n", c.Evidence)
				}
			}
		}
	case "coverage":
		for _, c := range s.All {
			fmt.Fprintf(&text, "%-10s %s  @%s  %s\n", c.Stage, c.ID, c.progress.Owner, c.Check)
		}
	case "network":
		text.WriteString(s.Network)
	case "activity":
		for _, e := range s.Events {
			fmt.Fprintf(&text, "%s  %s / %s  %s %s\n", e.At.UTC().Format(time.RFC3339), e.Person, e.Device, e.Action, e.Task)
		}
	}
	return strings.TrimSpace(text.String())
}

func parseTicket(args []string) (operation, bool) {
	if len(args) == 0 {
		return operation{}, false
	}
	op := operation{Action: args[0]}
	switch op.Action {
	case "board", "network", "coverage", "activity":
		return op, len(args) == 1
	case "submit", "assign":
		if len(args) != 4 {
			return operation{}, false
		}
		op.Ref = args[3]
	case "start":
		if len(args) == 4 && args[3] == "checked" {
			op.Ref = args[3]
		} else if len(args) != 3 {
			return operation{}, false
		}
	case "renew", "pause", "approve", "changes":
		if len(args) != 3 {
			return operation{}, false
		}
	default:
		return operation{}, false
	}
	rev, err := strconv.ParseUint(strings.TrimPrefix(args[2], "v"), 10, 64)
	op.Revision = rev
	op.Path = args[1]
	return op, err == nil && rev > 0 && label.MatchString(op.Path)
}

//go:embed board.html
var boardHTML string
var dashboard = template.Must(template.New("board").Parse(boardHTML))

func renderHTML(w io.Writer, s screen) error { return dashboard.Execute(w, s) }
