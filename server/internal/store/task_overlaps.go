// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"net/url"
	"path"
	"sort"
	"strings"
	"unicode"
)

type TaskOverlap struct {
	Kind        string   `json:"kind"`
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	Machine     *string  `json:"machine"`
	Branch      *string  `json:"branch"`
	State       string   `json:"state"`
	Reason      string   `json:"reason"`
	SharedPaths []string `json:"shared_paths"`
}

type taskPlan struct {
	Paths    []string `json:"paths"`
	Branch   string   `json:"branch"`
	Checkout string   `json:"checkout"`
}

type taskAgentStatus struct {
	State   string `json:"state"`
	Task    string `json:"task"`
	Repo    string `json:"repo"`
	Branch  string `json:"branch"`
	Machine string `json:"machine"`
	Changed []struct {
		Path      string `json:"path"`
		Committed bool   `json:"committed"`
	} `json:"changed_files"`
}

type taskAgentWork struct {
	id      string
	title   string
	repo    string
	state   string
	machine *string
	branch  *string
	paths   map[string]struct{}
}

var taskTitleStopWords = map[string]struct{}{
	"about": {}, "after": {}, "again": {}, "against": {}, "also": {}, "and": {}, "any": {}, "are": {}, "because": {}, "been": {}, "before": {}, "being": {}, "between": {}, "both": {}, "but": {}, "can": {}, "could": {}, "did": {}, "does": {}, "doing": {}, "done": {}, "each": {}, "for": {}, "from": {}, "had": {}, "has": {}, "have": {}, "into": {}, "its": {}, "just": {}, "more": {}, "most": {}, "not": {}, "now": {}, "our": {}, "out": {}, "over": {}, "same": {}, "should": {}, "some": {}, "such": {}, "than": {}, "that": {}, "the": {}, "their": {}, "then": {}, "there": {}, "these": {}, "they": {}, "this": {}, "those": {}, "through": {}, "under": {}, "was": {}, "were": {}, "what": {}, "when": {}, "where": {}, "which": {}, "while": {}, "who": {}, "will": {}, "with": {}, "would": {}, "you": {}, "your": {},
}

// NormalizeTaskPaths removes the repo prefix Memro uses when naming files and
// leaves repo-relative paths suitable for storage and comparison.
func NormalizeTaskPaths(repo string, paths []string) []string {
	seen := make(map[string]struct{}, len(paths))
	out := make([]string, 0, len(paths))
	for _, raw := range paths {
		p := normalizeTaskPath(repo, raw)
		if p == "" {
			continue
		}
		if _, ok := seen[p]; ok {
			continue
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func normalizeTaskPath(repo, raw string) string {
	p := strings.TrimSpace(strings.ReplaceAll(raw, `\`, "/"))
	for strings.HasPrefix(p, "./") {
		p = strings.TrimPrefix(p, "./")
	}
	repo = strings.Trim(strings.ReplaceAll(strings.TrimSpace(repo), `\`, "/"), "/")
	if repo != "" {
		p = strings.TrimPrefix(p, repo+"/")
	}
	p = strings.TrimLeft(p, "/")
	p = strings.TrimRight(p, "/")
	p = path.Clean(p)
	if p == "." || p == ".." || strings.HasPrefix(p, "../") {
		return ""
	}
	return p
}

func taskPathsOverlap(a, b string) bool {
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func taskTitleWords(title string) map[string]struct{} {
	words := make(map[string]struct{})
	var word strings.Builder
	add := func() {
		w := strings.ToLower(word.String())
		word.Reset()
		if len([]rune(w)) >= 3 {
			if _, stop := taskTitleStopWords[w]; !stop {
				words[w] = struct{}{}
			}
		}
	}
	for _, r := range title {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			word.WriteRune(r)
		} else {
			add()
		}
	}
	add()
	return words
}

func taskTitleSimilarity(a, b string) float64 {
	left, right := taskTitleWords(a), taskTitleWords(b)
	if len(left) == 0 || len(right) == 0 {
		return 0
	}
	intersection := 0
	for word := range left {
		if _, ok := right[word]; ok {
			intersection++
		}
	}
	union := len(left) + len(right) - intersection
	return float64(intersection) / float64(union)
}

func overlapReason(hasPaths, hasTitle bool) string {
	if hasPaths && hasTitle {
		return "paths+title"
	}
	if hasPaths {
		return "paths"
	}
	return "title"
}

func sharedTaskPaths(repo string, ours, theirs []string) []string {
	shared := make([]string, 0)
	seen := map[string]struct{}{}
	for _, a := range NormalizeTaskPaths(repo, ours) {
		for _, b := range NormalizeTaskPaths(repo, theirs) {
			if taskPathsOverlap(a, b) {
				common := a
				if strings.HasPrefix(b, a+"/") {
					common = b
				}
				if _, ok := seen[common]; !ok {
					seen[common] = struct{}{}
					shared = append(shared, common)
				}
				break
			}
		}
	}
	sort.Strings(shared)
	return shared
}

func statusOf(raw json.RawMessage) taskAgentStatus {
	var status taskAgentStatus
	_ = json.Unmarshal(raw, &status)
	return status
}

func terminalAgentState(state string) bool {
	return state == "finished" || state == "stopped" || state == "crashed"
}

func taggedValue(text, tag string) string {
	marker := tag + ":"
	idx := strings.Index(text, marker)
	if idx < 0 {
		return ""
	}
	value := text[idx+len(marker):]
	if end := strings.IndexAny(value, "] \t\r\n"); end >= 0 {
		value = value[:end]
	}
	return value
}

func pathsFromAgentIntent(repo, intent string) []string {
	if encoded := taggedValue(intent, "memro-files"); encoded != "" {
		var paths []string
		for _, item := range strings.Split(encoded, ",") {
			if decoded, err := url.PathUnescape(item); err == nil {
				paths = append(paths, decoded)
			}
		}
		return NormalizeTaskPaths(repo, paths)
	}
	return nil
}

func planFromIntent(intent string) *taskPlan {
	const tag = "memro-plan:"
	idx := strings.Index(intent, tag)
	if idx < 0 {
		return nil
	}
	var plan taskPlan
	if json.Unmarshal([]byte(intent[idx+len(tag):]), &plan) != nil {
		return nil
	}
	return &plan
}

func taskAgentTitle(status taskAgentStatus, intent string) string {
	if title := strings.TrimSpace(status.Task); title != "" {
		return title
	}
	if _, _, plan := strings.Cut(intent, "memro-plan:"); plan {
		return ""
	}
	if _, task, ok := strings.Cut(intent, " — "); ok {
		return strings.TrimSpace(task)
	}
	return strings.TrimSpace(intent)
}

func shortTaskTitle(title string) string {
	title = strings.TrimSpace(title)
	runes := []rune(title)
	if len(runes) > 120 {
		return string(runes[:119]) + "…"
	}
	return title
}

// TaskOverlaps returns same-repo work in this coordination scope. It only
// reads tasks and active coordination state visible to the caller's scope.
func (s *Store) TaskOverlaps(ctx context.Context, scope, repo, title string, paths []string, excludeSession string) ([]TaskOverlap, error) {
	repo = strings.TrimSpace(repo)
	paths = NormalizeTaskPaths(repo, paths)
	tasks, err := s.ListTasks(ctx, scope, repo, "", "", "")
	if err != nil {
		return nil, err
	}
	out := make([]TaskOverlap, 0)
	for _, task := range tasks {
		if task.State == "completed" || task.State == "cancelled" || task.State == "failed" {
			continue
		}
		shared := sharedTaskPaths(repo, paths, task.Paths)
		hasTitle := taskTitleSimilarity(title, task.Title) >= 0.5
		if len(shared) == 0 && !hasTitle {
			continue
		}
		var branch *string
		if task.Result != nil && task.Result.Branch != "" {
			branch = strPtr(task.Result.Branch)
		}
		out = append(out, TaskOverlap{Kind: "task", ID: task.ID, Title: task.Title, Machine: task.Machine, Branch: branch, State: task.State, Reason: overlapReason(len(shared) > 0, hasTitle), SharedPaths: shared})
	}

	leases, intents, err := s.ActiveCoordination(ctx, scope, "")
	if err != nil {
		return nil, err
	}
	history, err := s.RecentAgentLeases(ctx, scope)
	if err != nil {
		return nil, err
	}
	newestHistory := map[string]string{}
	for _, lease := range history {
		if _, seen := newestHistory[lease.HolderSession]; !seen {
			newestHistory[lease.HolderSession] = statusOf(lease.Status).State
		}
	}

	presence, err := s.FreshPresence(ctx, scope, "")
	if err != nil {
		return nil, err
	}
	machines := map[string]string{}
	for _, p := range presence {
		if p.Session != "" && p.Machine != "" {
			machines[p.Session] = p.Machine
		}
	}
	work := map[string]*taskAgentWork{}
	currentAgentState := map[string]string{}
	getWork := func(session string) *taskAgentWork {
		if session == "" {
			return nil
		}
		if w := work[session]; w != nil {
			return w
		}
		w := &taskAgentWork{id: session, state: "working", paths: map[string]struct{}{}}
		if machine := machines[session]; machine != "" {
			w.machine = strPtr(machine)
		}
		work[session] = w
		return w
	}
	for _, lease := range leases {
		w := getWork(lease.HolderSession)
		if w == nil {
			continue
		}
		if strings.HasPrefix(lease.Resource, "agents/") {
			status := statusOf(lease.Status)
			currentAgentState[lease.HolderSession] = status.State
			w.title, w.repo, w.state = taskAgentTitle(status, lease.Intent), status.Repo, status.State
			if w.state == "" {
				w.state = "working"
			}
			if status.Machine != "" {
				w.machine = strPtr(status.Machine)
			}
			if status.Branch != "" {
				w.branch = strPtr(status.Branch)
			}
			for _, file := range status.Changed {
				if !file.Committed && w.repo == repo {
					if p := normalizeTaskPath(repo, file.Path); p != "" {
						w.paths[p] = struct{}{}
					}
				}
			}
			for _, p := range pathsFromAgentIntent(repo, lease.Intent) {
				w.paths[p] = struct{}{}
			}
			if encoded := taggedValue(lease.Intent, "memro-branch"); encoded != "" && w.branch == nil {
				if branch, decodeErr := url.PathUnescape(encoded); decodeErr == nil && branch != "" {
					w.branch = strPtr(branch)
				}
			}
			continue
		}
		if pathInRepo := pathForRepo(repo, w.repo, lease.Resource); pathInRepo != "" {
			w.paths[pathInRepo] = struct{}{}
		}
		if w.title == "" {
			w.title = taskAgentTitle(taskAgentStatus{}, lease.Intent)
		}
	}
	for _, intent := range intents {
		if intent.FromPerson {
			continue
		}
		w := getWork(intent.Session)
		if w == nil {
			continue
		}
		if plan := planFromIntent(intent.Intent); plan != nil {
			if w.repo == repo || path.Base(path.Clean(plan.Checkout)) == repo {
				for _, p := range NormalizeTaskPaths(repo, plan.Paths) {
					w.paths[p] = struct{}{}
				}
			}
			if plan.Branch != "" {
				w.branch = strPtr(plan.Branch)
			}
			continue
		}
		if p := pathForRepo(repo, w.repo, intent.Resource); p != "" {
			w.paths[p] = struct{}{}
		}
		for _, p := range pathsFromAgentIntent(repo, intent.Intent) {
			w.paths[p] = struct{}{}
		}
		if w.title == "" {
			w.title = taskAgentTitle(taskAgentStatus{}, intent.Intent)
		}
	}
	ids := make([]string, 0, len(work))
	for id := range work {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		w := work[id]
		if id == excludeSession || (w.repo != "" && w.repo != repo) {
			continue
		}
		state, hasCurrentAgent := currentAgentState[id]
		if !hasCurrentAgent {
			state = newestHistory[id]
		}
		if terminalAgentState(state) {
			continue
		}
		agentPaths := make([]string, 0, len(w.paths))
		for p := range w.paths {
			agentPaths = append(agentPaths, p)
		}
		shared := sharedTaskPaths(repo, paths, agentPaths)
		hasTitle := w.title != "" && taskTitleSimilarity(title, w.title) >= 0.5
		if len(shared) == 0 && !hasTitle {
			continue
		}
		out = append(out, TaskOverlap{Kind: "agent", ID: id, Title: shortTaskTitle(w.title), Machine: w.machine, Branch: w.branch, State: w.state, Reason: overlapReason(len(shared) > 0, hasTitle), SharedPaths: shared})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Kind != out[j].Kind {
			return out[i].Kind < out[j].Kind
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func pathForRepo(repo, agentRepo, raw string) string {
	raw = strings.TrimSpace(strings.ReplaceAll(raw, `\`, "/"))
	if raw == "" || strings.HasPrefix(raw, "agents/") || strings.HasPrefix(raw, "plans/") || strings.HasPrefix(raw, "inbox/") {
		return ""
	}
	if repo != "" && strings.HasPrefix(raw, repo+"/") {
		return normalizeTaskPath(repo, raw)
	}
	if agentRepo == repo {
		return normalizeTaskPath(repo, raw)
	}
	return ""
}
