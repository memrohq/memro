// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

type plan struct {
	Project, Goal string
	People        map[string]string
	Required      []string
	Tasks         []ticket
}
type ticket struct {
	ID, Title, Owner, Path, Check string
	After                         []string
}

var signIn = regexp.MustCompile("(?i)\\b(login|log[ -]?in|sign[ -]?in|authentication|auth)\\b")
var loginKeys = []string{"form", "password", "session", "endpoint", "journey"}

// A proposal is editable data, never runnable instructions or an automatic grant.
func propose(project, goal, owners string) (plan, error) {
	p := plan{Project: project, Goal: strings.TrimSpace(goal), People: map[string]string{}}
	names := strings.Split(owners, ",")
	for i, name := range names {
		name = strings.TrimSpace(name)
		if !label.MatchString(name) || name == "host" || p.People[name] != "" {
			return plan{}, errors.New("choose distinct member names, excluding host")
		}
		names[i] = name
		p.People[name] = "worker"
	}
	add := func(id, title, path, check string, after ...string) {
		p.Required = append(p.Required, id)
		p.Tasks = append(p.Tasks, ticket{id, title, names[len(p.Tasks)%len(names)], path, check, after})
	}
	if signIn.MatchString(goal) {
		add("form", "Sign-in form", "web/login", "Submit once and display a generic failure.")
		add("password", "Verify credentials", "server/password", "Accept valid credentials and reject wrong passwords and unknown accounts.")
		add("session", "Session lifecycle", "server/session", "Logout and expiry invalidate the session.")
		add("endpoint", "Connect authentication endpoint", "server/routes/login", "Only verified users receive a session.", "password", "session")
		deps := []string{"form", "endpoint"}
		usedTemplate := false
		for i, outcome := range strings.Split(p.Goal, ";") {
			outcome = strings.TrimSpace(outcome)
			if outcome == "" {
				return plan{}, errors.New("empty outcome")
			}
			if !usedTemplate && signIn.MatchString(outcome) {
				usedTemplate = true
				continue
			}
			id := fmt.Sprintf("part-%d", i+1)
			add(id, outcome, "src/"+id, "Verify this outcome and its failure case.")
			deps = append(deps, id)
		}
		add("journey", "Browser acceptance test", "tests/e2e/login", "Test sign-in, wrong password, unknown account, expiry, logout and denied access.", deps...)
	} else {
		add("contract", "Define contract for "+p.Goal, "spec", "Review inputs, outputs and failure behavior.")
		var parts []string
		for i, item := range strings.Split(p.Goal, ";") {
			if strings.TrimSpace(item) == "" {
				return plan{}, errors.New("empty goal or outcome")
			}
			id := fmt.Sprintf("part-%d", i+1)
			add(id, strings.TrimSpace(item), "src/"+id, "Demonstrate the requested outcome and a failure case.", "contract")
			parts = append(parts, id)
		}
		add("integrate", "Connect the components", "integration", "Exercise the agreed contract across components.", parts...)
		add("journey", "Check the complete journey", "tests/e2e", "Run the scenario with valid and invalid inputs.", "integrate")
	}
	return p, p.validate()
}

func plain(s string, limit int) bool {
	return strings.TrimSpace(s) != "" && len(s) <= limit && strings.IndexFunc(s, func(r rune) bool { return !unicode.IsPrint(r) }) < 0
}

func (p plan) missing() []string {
	var missing []string
	for _, id := range p.Required {
		if !slices.ContainsFunc(p.Tasks, func(t ticket) bool { return t.ID == id }) {
			missing = append(missing, id)
		}
	}
	return missing
}
func (p plan) validate() error {
	if !label.MatchString(p.Project) || p.Project == "agents" || p.Project == "plans" || !plain(p.Goal, 300) || len(p.People) > 16 || len(p.Tasks) > 64 || len(p.Required) < 1 || len(p.Required) > 64 {
		return errors.New("invalid project, goal, roster or ticket count")
	}
	for name, role := range p.People {
		if !label.MatchString(name) || name == "host" || (role != "worker" && role != "reviewer" && role != "viewer") {
			return fmt.Errorf("invalid member or role %q", name)
		}
	}
	if signIn.MatchString(p.Goal) {
		for _, key := range loginKeys {
			if !slices.Contains(p.Required, key) {
				return fmt.Errorf("missing sign-in requirement %s", key)
			}
		}
	}
	required := map[string]bool{}
	for _, key := range p.Required {
		if !label.MatchString(key) || required[key] {
			return errors.New("invalid or duplicate requirement")
		}
		required[key] = true
	}
	if gap := p.missing(); len(gap) > 0 {
		return fmt.Errorf("missing tickets: %s", strings.Join(gap, ", "))
	}
	byID := map[string]ticket{}
	for i, t := range p.Tasks {
		if !label.MatchString(t.ID) || byID[t.ID].ID != "" || !validPath(t.Path) || !plain(t.Title, 360) || !plain(t.Check, 512) || p.People[t.Owner] != "worker" || len(t.After) > 64 {
			return fmt.Errorf("invalid or duplicate ticket %q, check, path or owner", t.ID)
		}
		for _, prior := range p.Tasks[:i] {
			a, b := strings.ToLower(t.Path)+"/", strings.ToLower(prior.Path)+"/"
			if strings.HasPrefix(a, b) || strings.HasPrefix(b, a) || strings.EqualFold(strings.Join(strings.Fields(t.Title), " "), strings.Join(strings.Fields(prior.Title), " ")) {
				return fmt.Errorf("overlap between %s and %s", prior.ID, t.ID)
			}
		}
		byID[t.ID] = t
	}
	if signIn.MatchString(p.Goal) {
		for id, needed := range map[string][]string{"endpoint": {"password", "session"}, "journey": {"form", "endpoint"}} {
			for _, dep := range needed {
				if !slices.Contains(byID[id].After, dep) {
					return fmt.Errorf("%s must wait for %s", id, dep)
				}
			}
		}
	}
	visited := map[string]bool{}
	var visit func(string) error
	visit = func(id string) error {
		task, ok := byID[id]
		if !ok {
			return fmt.Errorf("missing prerequisite %q", id)
		}
		if done, seen := visited[id]; seen {
			if !done {
				return fmt.Errorf("dependency cycle at %s", id)
			}
			return nil
		}
		visited[id] = false
		for _, dep := range task.After {
			if err := visit(dep); err != nil {
				return err
			}
		}
		visited[id] = true
		return nil
	}
	for _, task := range p.Tasks {
		if err := visit(task.ID); err != nil {
			return err
		}
	}
	return nil
}
