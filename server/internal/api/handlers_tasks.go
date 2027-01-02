// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

var taskSecretAssignment = regexp.MustCompile(`(?i)(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)`)
var taskBearerSecret = regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._~+/-]+=*`)
var taskTokenSecret = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b`)

func taskInternalError(w http.ResponseWriter, message string, err error) {
	slog.Error(message, "err", err)
	httpError(w, http.StatusInternalServerError, message)
}

func safeTaskText(v string) string {
	v = taskSecretAssignment.ReplaceAllString(v, "$1=[REDACTED]")
	v = taskBearerSecret.ReplaceAllString(v, "Bearer [REDACTED]")
	return taskTokenSecret.ReplaceAllString(v, "[REDACTED]")
}

func requestedTeamID(w http.ResponseWriter, r *http.Request) (*uuid.UUID, bool) {
	raw := r.Header.Get("X-Team-Id")
	if raw == "" {
		raw = r.URL.Query().Get("team_id")
	}
	if raw == "" {
		return nil, true
	}
	id, err := uuid.Parse(raw)
	if err != nil {
		httpError(w, 400, "Invalid team id")
		return nil, false
	}
	return &id, true
}

// Human dashboard sessions select their team explicitly because they do not
// authenticate through a team API key. The membership lookup keeps this scope
// under the same permissions table as team agents.
func (s *Server) taskAgent(w http.ResponseWriter, r *http.Request, a Agent) (Agent, bool) {
	if a.RunClaims != nil && a.UserID != nil {
		role, team, err := s.store.TeamAccess(r.Context(), a.TenantID, *a.UserID)
		if err != nil {
			taskInternalError(w, "Failed to resolve workspace team scope", err)
			return a, false
		}
		if role != "" {
			a.Team = &team
			a.TeamRole = role
		}
	}
	if a.Team != nil || a.Via != "session" || a.UserID == nil {
		return a, true
	}
	id, ok := requestedTeamID(w, r)
	if !ok || id == nil {
		return a, ok
	}
	role, team, err := s.store.TeamAccess(r.Context(), *id, *a.UserID)
	if err != nil {
		taskInternalError(w, "Failed to resolve team membership", err)
		return a, false
	}
	if role == "" {
		httpError(w, 403, "You are not a member of this team")
		return a, false
	}
	a.Team = &team
	a.TeamRole = role
	return a, true
}
func taskSession(r *http.Request, a Agent) string {
	if a.RunClaims != nil {
		return a.RunClaims.SessionID
	}
	return coordinationSession(r, a, "")
}

// A coordination session is a client-selected label. Bind it to the
// authenticated credential before using it to identify a task worker.
func taskWorker(r *http.Request, a Agent) store.TaskWorkerIdentity {
	w := store.TaskWorkerIdentity{Session: safeTaskText(taskSession(r, a))}
	if a.UserID != nil {
		w.UserID = a.UserID.String()
	}
	switch {
	case a.RunClaims != nil:
		w.Principal = "workspace:" + a.RunClaims.WorkspaceID
	case a.KeyID != nil:
		w.Principal = "key:" + a.KeyID.String()
	case a.SigningKey != "":
		w.Principal = "sig:" + a.SigningKey
	case a.Via == "session" && a.UserID != nil:
		w.Principal = "user:" + a.UserID.String()
	}
	return w
}

func (s *Server) taskReadAllowed(w http.ResponseWriter, a Agent) bool {
	if a.Team == nil || a.teamCan(permCoordView) {
		return true
	}
	httpError(w, http.StatusForbidden, "Your role in this team cannot view coordination tasks")
	return false
}
func (s *Server) taskWriteAllowed(w http.ResponseWriter, a Agent) bool {
	if a.Team == nil || (a.teamCan(permCoordTask) && a.teamCan(permCoordClaim)) {
		return true
	}
	httpError(w, http.StatusForbidden, "Your role in this team cannot manage coordination tasks")
	return false
}
func taskID(r *http.Request) (string, error) {
	id := r.PathValue("id")
	if !strings.HasPrefix(id, "tsk_") || len(id) < 8 {
		return "", errors.New("invalid task id")
	}
	return id, nil
}
func taskActor(a Agent, session string) store.TaskActor {
	if a.Via == "session" && a.UserID != nil {
		id := a.UserID.String()
		return store.TaskActor{Kind: "human", UserID: &id, Name: nil}
	}
	session = safeTaskText(session)
	var userID *string
	if a.UserID != nil {
		v := a.UserID.String()
		userID = &v
	}
	return store.TaskActor{Kind: "agent", UserID: userID, Session: &session}
}
func sanitizeTaskResult(v *store.TaskResult) {
	if v == nil {
		return
	}
	v.Branch = safeTaskText(v.Branch)
	v.Commit = safeTaskText(v.Commit)
	v.Summary = safeTaskText(v.Summary)
	if v.PRURL != nil {
		x := safeTaskText(*v.PRURL)
		v.PRURL = &x
	}
	v.Tests.Command = safeTaskText(v.Tests.Command)
	v.Tests.Summary = safeTaskText(v.Tests.Summary)
	if v.Verification != nil {
		// Worker-provided verification is retained for the reviewer, but it is
		// advisory and cannot be used for automatic approval or landing.
		v.Verification.SelfReported = true
		v.Verification.Commit = safeTaskText(v.Verification.Commit)
		v.Verification.Base = safeTaskText(v.Verification.Base)
		v.Verification.VerifiedBy = safeTaskText(v.Verification.VerifiedBy)
		if !v.Verification.At.IsZero() {
			v.Verification.At = v.Verification.At.UTC()
		}
		for i := range v.Verification.DiffFiles {
			v.Verification.DiffFiles[i] = safeTaskText(v.Verification.DiffFiles[i])
		}
		v.Verification.Tests.Command = safeTaskText(v.Verification.Tests.Command)
		v.Verification.Tests.Summary = safeTaskText(v.Verification.Tests.Summary)
		if len(v.Verification.Tests.Summary) > 2000 {
			runes := []rune(v.Verification.Tests.Summary)
			if len(runes) > 2000 {
				v.Verification.Tests.Summary = string(runes[:2000])
			}
		}
	}
}
func (s *Server) humanSession(w http.ResponseWriter, a Agent) bool {
	if a.Via == "session" && a.UserID != nil {
		return true
	}
	writeRedactedJSON(w, http.StatusForbidden, map[string]string{"error": "human_session_required"})
	return false
}
func (s *Server) taskReviewer(a Agent, t *store.Task) bool {
	if a.UserID != nil && t.CreatedBy.UserID != nil && a.UserID.String() == *t.CreatedBy.UserID {
		return true
	}
	return a.Team != nil && a.teamCan(permPolicyManage)
}
func (s *Server) taskCanReview(a Agent, t *store.Task) bool {
	if a.Via != "session" || a.UserID == nil {
		return false
	}
	if t.Reviewer != nil {
		return *t.Reviewer == a.UserID.String()
	}
	return s.taskReviewer(a, t)
}

// taskNotice puts a task change in an agent's inbox (#492), so the agent that
// created a task hears when it is done and the worker hears its review, without
// the person relaying it. Only agent sessions have an inbox a hook reads.
func taskNotice(r *http.Request, a Agent, t *store.Task, to, text string) *store.Intent {
	from := taskSession(r, a)
	if t == nil || to == "" || to == from || !strings.Contains(to, ":") || strings.HasPrefix(to, "key:") || strings.HasPrefix(to, "sig:") || strings.HasPrefix(to, "any:") {
		return nil
	}
	title := t.Title
	if chars := []rune(title); len(chars) > 120 {
		title = string(chars[:120]) + "…"
	}
	if pr := taskPR(t); pr != "" && !strings.Contains(text, pr) {
		text += " PR: " + pr
	}
	// The time keeps each round its own message: the reader skips text it has already seen.
	stamp := t.UpdatedAt.UTC().Format("2006-01-02 15:04:05.000000 UTC")
	msg := safeTaskText(fmt.Sprintf("Task %s (%s) %s", t.ID, title, text))
	suffix := " (" + stamp + ")"
	if limit := 1000 - len(suffix) - len("…"); len(msg) > limit {
		msg = strings.ToValidUTF8(msg[:limit], "") + "…"
	}
	msg += suffix
	return &store.Intent{Resource: "inbox/" + to, AgentID: a.ID, Session: from, Intent: msg}
}

// taskPR is t's saved PR link, or "".
func taskPR(t *store.Task) string {
	if t.Result == nil || t.Result.PRURL == nil {
		return ""
	}
	return *t.Result.PRURL
}

// taskCreator is the agent session that created t, or "".
func taskCreator(t *store.Task) string {
	if t == nil || t.CreatedBy.Kind != "agent" || t.CreatedBy.Session == nil {
		return ""
	}
	return *t.CreatedBy.Session
}

// taskWorkerSession is who works on t: the current attempt's worker, else a named assignee.
func taskWorkerSession(t *store.Task) string {
	if t == nil {
		return ""
	}
	if t.Attempt != nil && t.Attempt.Worker.Session != "" {
		return t.Attempt.Worker.Session
	}
	return t.Assignee
}

// agentReviewer: a task created with review "agent" can be sent back with
// changes by the agent that created it, never by the agent that did the work
// (#492). Session labels are chosen by the caller, so this guards against an
// agent's mistakes, not against another agent of the same person: the most a
// forged label can do is send work back. Approval stays with a person.
func agentReviewer(r *http.Request, a Agent, t *store.Task, decision string) bool {
	if decision != "changes" || a.Via == "session" || t.Review != "agent" || t.CreatedBy.UserID == nil || a.UserID == nil || a.UserID.String() != *t.CreatedBy.UserID {
		return false
	}
	me := taskSession(r, a)
	return me != "" && me == taskCreator(t) && me != taskWorkerSession(t)
}
func (s *Server) coordinationTasks(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	scope := coordinationScope(a)
	if r.Method == http.MethodGet {
		tasks, err := s.store.ListTasks(r.Context(), scope, r.URL.Query().Get("repo"), r.URL.Query().Get("state"), r.URL.Query().Get("assignee"), r.URL.Query().Get("machine"))
		if err != nil {
			taskInternalError(w, "Failed to list tasks", err)
			return
		}
		page := map[string]any{"tasks": tasks}
		q := r.URL.Query()
		// Attach optional review reminders only to the creator's own recovery request.
		// Never infer the creator from a freely chosen assignee filter alone.
		if q.Get("include_pending_reviews") == "1" && a.Via != "session" && a.UserID != nil &&
			q.Get("repo") == "" && q.Get("state") == "" && q.Get("machine") == "" {
			if me := taskSession(r, a); me != "" && me == q.Get("assignee") {
				if pending, err := s.store.PendingReviews(r.Context(), scope, a.UserID.String(), me); err == nil {
					page["pending_reviews"] = pending
				}
			}
		}
		if q.Get("include_running_titles") == "1" && q.Get("state") == "ready" && q.Get("repo") == "" && q.Get("assignee") == "" && q.Get("machine") == "" {
			// Optional context must not prevent pickup of ready tasks.
			if titles, err := s.store.RunningTaskTitles(r.Context(), scope); err == nil {
				page["running_titles"] = titles
			}
		}
		writeRedactedJSON(w, 200, page)
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	var req struct {
		Repo           string                 `json:"repo"`
		Title          string                 `json:"title"`
		Brief          string                 `json:"brief"`
		Paths          []string               `json:"paths"`
		AllowDuplicate bool                   `json:"allow_duplicate"`
		After          []string               `json:"after"`
		Base           string                 `json:"base"`
		Machine        *string                `json:"machine"`
		Assignee       string                 `json:"assignee"`
		Reviewer       *string                `json:"reviewer"`
		Review         string                 `json:"review"`
		RetryPolicy    store.TaskRetryPolicy  `json:"retry_policy"`
		Requires       store.TaskRequirements `json:"requires"`
		TestCommand    *string                `json:"test_command"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil || strings.TrimSpace(req.Repo) == "" || strings.TrimSpace(req.Title) == "" || strings.TrimSpace(req.Brief) == "" {
		httpError(w, 400, "repo, title, and brief are required")
		return
	}
	if req.Review == "" {
		req.Review = "human"
	}
	if req.Review != "none" && req.Review != "human" && req.Review != "agent" {
		httpError(w, 400, "review must be none, human, or agent")
		return
	}
	if req.TestCommand != nil && strings.TrimSpace(*req.TestCommand) == "" {
		httpError(w, 400, "test_command must be null or a non-empty command")
		return
	}
	if req.Requires.Tool != nil && *req.Requires.Tool != "codex" && *req.Requires.Tool != "claude" {
		httpError(w, 400, "requires.tool must be codex, claude, or null")
		return
	}
	if req.Machine != nil {
		m := strings.TrimSpace(*req.Machine)
		if m == "" {
			httpError(w, 400, "machine must be omitted or non-empty")
			return
		}
		req.Machine = &m
	}
	if req.Reviewer != nil {
		userID, err := uuid.Parse(strings.TrimSpace(*req.Reviewer))
		if err != nil || userID == uuid.Nil {
			httpError(w, 400, "reviewer must be a user UUID or null")
			return
		}
		v := userID.String()
		req.Reviewer = &v
	}
	if req.TestCommand != nil {
		value := safeTaskText(strings.TrimSpace(*req.TestCommand))
		req.TestCommand = &value
	}
	req.Repo = safeTaskText(req.Repo)
	req.Base = safeTaskText(req.Base)
	req.Assignee = safeTaskText(req.Assignee)
	for i := range req.After {
		req.After[i] = safeTaskText(req.After[i])
	}
	if req.RetryPolicy.MaxAttempts == 0 {
		req.RetryPolicy.MaxAttempts = 2
	}
	if req.RetryPolicy.MaxAttempts < 1 {
		httpError(w, 400, "retry_policy.max_attempts must be positive")
		return
	}
	createdBy := taskActor(a, taskSession(r, a))
	req.Title = safeTaskText(req.Title)
	req.Brief = safeTaskText(req.Brief)
	req.Repo = safeTaskText(strings.TrimSpace(req.Repo))
	for i := range req.Paths {
		req.Paths[i] = safeTaskText(req.Paths[i])
	}
	overlaps, err := s.store.TaskOverlaps(r.Context(), scope, req.Repo, req.Title, req.Paths, taskSession(r, a))
	if err != nil {
		taskInternalError(w, "Failed to check for overlapping work", err)
		return
	}
	// A task that runs after another one continues it; it doesn't duplicate it.
	overlaps = slices.DeleteFunc(overlaps, func(o store.TaskOverlap) bool { return o.Kind == "task" && slices.Contains(req.After, o.ID) })
	if len(overlaps) > 0 && !req.AllowDuplicate {
		writeRedactedJSON(w, http.StatusConflict, map[string]any{"error": "possible duplicate work", "overlaps": overlaps})
		return
	}
	task := store.Task{ScopeKey: scope, TeamID: teamID(a), CreatedBy: createdBy, Repo: req.Repo, Paths: req.Paths, Title: strings.TrimSpace(req.Title), Brief: req.Brief, After: req.After, Base: req.Base, Machine: req.Machine, Assignee: req.Assignee, Reviewer: req.Reviewer, Review: req.Review, RetryPolicy: req.RetryPolicy, Requires: req.Requires, TestCommand: req.TestCommand}
	t, err := s.store.CreateTask(r.Context(), task)
	if errors.Is(err, store.ErrTaskDependency) {
		httpError(w, 400, err.Error())
		return
	}
	var cycle *store.TaskDependencyCycleError
	if errors.As(err, &cycle) {
		writeRedactedJSON(w, 400, map[string]any{"error": "dependency_cycle", "path": cycle.Path})
		return
	}
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 400, "A task dependency was not found in this coordination scope")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to create task", err)
		return
	}
	s.changed(scope)
	if req.AllowDuplicate {
		t.Overlaps = overlaps
		for _, o := range overlaps {
			if o.Kind == "task" {
				s.store.RecordHealth(r.Context(), scope, a.ID, taskSession(r, a), "overlap-override")
				break
			}
		}
	}
	writeRedactedJSON(w, 201, t)
}

// POST /coordination/tasks/{id}/finish {"state":"completed"|"cancelled",
// "pr_url","merge_commit","note"}: finishes a task no dispatcher worker holds,
// such as an interactive agent's task whose PR merged or closed (#324).
func (s *Server) coordinationTaskFinish(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		State       string `json:"state"`
		PRURL       string `json:"pr_url"`
		MergeCommit string `json:"merge_commit"`
		Note        string `json:"note"`
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || (req.State != "completed" && req.State != "cancelled") {
		httpError(w, 400, `state must be "completed" or "cancelled"`)
		return
	}
	req.PRURL = strings.TrimSpace(req.PRURL)
	if req.PRURL != "" && !taskPRURL.MatchString(req.PRURL) {
		httpError(w, 400, "pr_url must be a GitHub pull request URL")
		return
	}
	req.MergeCommit = strings.TrimSpace(req.MergeCommit)
	if req.MergeCommit != "" && !taskCommitSHA.MatchString(req.MergeCommit) {
		httpError(w, 400, "merge_commit must be a commit SHA")
		return
	}
	t, err := s.store.FinishTask(r.Context(), coordinationScope(a), id, req.State, req.PRURL, req.MergeCommit, safeTaskText(req.Note), taskActor(a, taskSession(r, a)), func(_ string, t *store.Task) *store.Intent {
		done := "is done"
		if t.State == "cancelled" {
			done = "was cancelled"
		}
		if pr := taskPR(t); pr != "" {
			done += ": " + pr
		} else if req.PRURL != "" {
			done += ": " + req.PRURL
		}
		if note := safeTaskText(req.Note); note != "" {
			done += ". " + note
		}
		return taskNotice(r, a, t, taskCreator(t), done+".")
	})
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if errors.Is(err, store.ErrTaskTransition) {
		httpError(w, 409, err.Error())
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to finish task", err)
		return
	}
	s.changed(t.ScopeKey)
	writeRedactedJSON(w, 200, t)
}

var (
	taskPRURL     = regexp.MustCompile(`^https://github\.com/[\w.-]+/[\w.-]+/pull/\d+$`)
	taskCommitSHA = regexp.MustCompile(`^[0-9a-f]{7,64}$`)
)

// POST /coordination/tasks/{id}/verify {"attempt_id","verification"}: a task
// verifier key (#361) records a trusted verification of the current attempt.
// Workers use their own keys, which can't, so a worker can't verify itself.
func (s *Server) coordinationTaskVerify(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if a.Via != "api_key" || a.KeyID == nil {
		httpError(w, http.StatusForbidden, "Only a task verifier key can verify tasks")
		return
	}
	if verifier, err := s.store.IsTaskVerifierKey(r.Context(), *a.KeyID); err != nil {
		taskInternalError(w, "Failed to check the key", err)
		return
	} else if !verifier {
		httpError(w, http.StatusForbidden, "Only a task verifier key can verify tasks")
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		AttemptID    string                  `json:"attempt_id"`
		Verification *store.TaskVerification `json:"verification"`
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || req.AttemptID == "" || req.Verification == nil {
		httpError(w, 400, "attempt_id and verification are required")
		return
	}
	result := &store.TaskResult{Verification: req.Verification}
	sanitizeTaskResult(result) // cleans the text fields; the store clears self_reported
	t, err := s.store.RecordTrustedVerification(r.Context(), coordinationScope(a), id, req.AttemptID, *result.Verification, taskActor(a, taskSession(r, a)))
	switch {
	case errors.Is(err, store.ErrTaskNotFound):
		httpError(w, 404, "Task not found")
	case errors.Is(err, store.ErrTaskStaleAttempt):
		writeRedactedJSON(w, 409, map[string]any{"error": "stale_attempt"})
	case errors.Is(err, store.ErrTaskTransition):
		httpError(w, 409, err.Error())
	case err != nil:
		taskInternalError(w, "Failed to verify task", err)
	default:
		s.changed(t.ScopeKey)
		writeRedactedJSON(w, 200, t)
	}
}

func (s *Server) coordinationTaskOverlaps(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	var req struct {
		Repo  string   `json:"repo"`
		Title string   `json:"title"`
		Paths []string `json:"paths"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil || strings.TrimSpace(req.Repo) == "" || strings.TrimSpace(req.Title) == "" {
		httpError(w, http.StatusBadRequest, "repo and title are required")
		return
	}
	req.Repo = safeTaskText(strings.TrimSpace(req.Repo))
	req.Title = safeTaskText(strings.TrimSpace(req.Title))
	for i := range req.Paths {
		req.Paths[i] = safeTaskText(req.Paths[i])
	}
	overlaps, err := s.store.TaskOverlaps(r.Context(), coordinationScope(a), req.Repo, req.Title, req.Paths, taskSession(r, a))
	if err != nil {
		taskInternalError(w, "Failed to check for overlapping work", err)
		return
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"overlaps": overlaps})
}
func teamID(a Agent) *uuid.UUID {
	if a.Team == nil {
		return nil
	}
	id := a.Team.ID
	return &id
}
func (s *Server) coordinationTaskGet(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	t, err := s.store.GetTask(r.Context(), coordinationScope(a), id)
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to read task", err)
		return
	}
	if r.URL.Query().Get("suggest") == "true" {
		scope, project, ok := s.coordinationProjectScope(w, r, a, t.Repo)
		if !ok {
			return
		}
		repo, details := store.NormalizeRepoID(t.Repo), true
		if project != nil {
			repo, details = project.RepoID, project.ShareIntents
		}
		suggestions, err := s.store.TaskSuggestions(r.Context(), coordinationScope(a), scope, repo, t, details)
		if err != nil {
			taskInternalError(w, "Failed to suggest task receivers", err)
			return
		}
		writeRedactedJSON(w, 200, map[string]any{"task_id": t.ID, "repo": repo, "suggestions": suggestions})
		return
	}
	writeRedactedJSON(w, 200, t)
}
func (s *Server) coordinationTaskClaim(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		Machine        string `json:"machine"`
		Session        string `json:"session"`
		Kind           string `json:"kind"`
		IdempotencyKey string `json:"idempotency_key"`
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || strings.TrimSpace(req.Machine) == "" || strings.TrimSpace(req.IdempotencyKey) == "" {
		httpError(w, 400, "machine and idempotency_key are required")
		return
	}
	if req.Kind != "" && req.Kind != "claude" && req.Kind != "codex" {
		httpError(w, 400, "kind must be claude, codex, or omitted")
		return
	}
	if strings.TrimSpace(req.Session) == "" {
		req.Session = taskSession(r, a)
	}
	if req.Session != taskSession(r, a) {
		httpError(w, 403, "session must match the authenticated session")
		return
	}
	if strings.HasPrefix(req.Machine, "workspace:") && (a.RunClaims == nil || req.Machine != "workspace:"+a.RunClaims.WorkspaceID) {
		httpError(w, 403, "workspace tasks can only be claimed by their hosted workspace runner")
		return
	}
	req.Machine = safeTaskText(req.Machine)
	req.Session = safeTaskText(req.Session)
	kind := "agent"
	if strings.HasPrefix(req.Machine, "workspace:") {
		kind = "hosted_workspace"
	} else if req.Kind == "claude" || req.Kind == "codex" {
		kind = req.Kind
	} else if tool, _, ok := strings.Cut(req.Session, ":"); ok {
		kind = tool
	}
	scope := coordinationScope(a)
	t, err := s.store.ClaimTask(r.Context(), scope, id, req.Machine, taskWorker(r, a), kind, req.IdempotencyKey)
	if errors.Is(err, store.ErrTaskClaimConflict) {
		httpError(w, 409, "Task is not ready, machine does not match, or another worker owns the claim")
		return
	}
	if errors.Is(err, store.ErrTaskNotCapable) {
		writeRedactedJSON(w, 409, map[string]string{"error": "not_capable"})
		return
	}
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to claim task", err)
		return
	}
	s.changed(scope)
	writeRedactedJSON(w, 200, t)
}
func (s *Server) coordinationTaskHeartbeat(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	attempt := r.PathValue("attempt_id")
	t, err := s.store.HeartbeatTaskAttempt(r.Context(), coordinationScope(a), id, attempt, taskWorker(r, a))
	if errors.Is(err, store.ErrTaskFenced) {
		httpError(w, 409, "Attempt is stale or fenced")
		return
	}
	if err != nil {
		httpError(w, 404, "Task or attempt not found")
		return
	}
	s.changed(t.ScopeKey)
	writeRedactedJSON(w, 200, t)
}
func (s *Server) coordinationTaskTransition(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		To         string            `json:"to"`
		AttemptID  string            `json:"attempt_id"`
		Note       json.RawMessage   `json:"note"`
		MainCommit string            `json:"main_commit"`
		Result     *store.TaskResult `json:"result"`
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || req.To == "" {
		httpError(w, 400, "to is required")
		return
	}
	note := ""
	noteKind := ""
	noteReason := ""
	if len(req.Note) > 0 {
		if json.Unmarshal(req.Note, &note) != nil {
			var structured struct {
				Kind    string `json:"kind"`
				Reason  string `json:"reason"`
				Summary string `json:"summary"`
			}
			if json.Unmarshal(req.Note, &structured) != nil {
				httpError(w, 400, "note must be a string or structured note")
				return
			}
			noteKind = structured.Kind
			noteReason = safeTaskText(structured.Reason)
			note = safeTaskText(structured.Summary)
		} else {
			note = safeTaskText(note)
		}
	}
	if noteKind == "verification_failed" && noteReason != "not_descendant" && noteReason != "empty_diff" && noteReason != "tests_failed" {
		httpError(w, 400, "verification_failed reason is invalid")
		return
	}
	sanitizeTaskResult(req.Result)
	switch req.To {
	case "running", "waiting_for_input", "review_required", "failed", "completed":
	default:
		httpError(w, 409, "Use claim, review, or recover for this lifecycle action")
		return
	}
	if strings.TrimSpace(req.AttemptID) == "" {
		httpError(w, 400, "attempt_id is required for worker writes")
		return
	}
	if req.To == "completed" {
		if strings.TrimSpace(req.MainCommit) == "" {
			httpError(w, 400, "main_commit is required")
			return
		}
		req.Result = &store.TaskResult{Commit: safeTaskText(req.MainCommit)}
	}
	worker := taskWorker(r, a)
	if (req.To == "running" && noteKind == "verification_failed") || (req.To == "review_required" && req.Result != nil && req.Result.Verification != nil && req.Result.Verification.Tests.Status != "passed") {
		scope := coordinationScope(a)
		updated, verifyErr := s.store.RecordVerificationFailure(r.Context(), scope, id, req.AttemptID, worker, noteReason, note, req.Result)
		if errors.Is(verifyErr, store.ErrTaskFenced) {
			httpError(w, 409, "Attempt is stale or fenced")
			return
		}
		if errors.Is(verifyErr, store.ErrTaskTransition) {
			httpError(w, 409, verifyErr.Error())
			return
		}
		if verifyErr != nil {
			taskInternalError(w, "Failed to record dispatcher verification", verifyErr)
			return
		}
		s.changed(scope)
		writeRedactedJSON(w, 200, updated)
		return
	}
	actor := taskActor(a, worker.Session)
	scope := coordinationScope(a)
	t, err := s.store.TransitionTask(r.Context(), scope, id, worker, req.To, note, req.Result, req.AttemptID, actor, func(from string, t *store.Task) *store.Intent {
		switch t.State {
		case "running":
			// A first start or an answered question isn't a correction pickup.
			if from == "changes_requested" && t.Review == "agent" {
				return taskNotice(r, a, t, taskCreator(t), "is being revised. The worker picked up the requested changes.")
			}
		case "review_required":
			notice := "is ready for review. A person must approve."
			if t.Review == "agent" {
				notice = "is ready for review. Request changes with `npx memro-cli task changes " + t.ID + " \"<what to fix>\"`, or ask a person to approve."
			}
			return taskNotice(r, a, t, taskCreator(t), notice)
		case "failed", "completed":
			return taskNotice(r, a, t, taskCreator(t), t.State+".")
		}
		return nil
	})
	if errors.Is(err, store.ErrTaskFenced) {
		httpError(w, 409, "Attempt is stale or fenced")
		return
	}
	if errors.Is(err, store.ErrTaskTransition) {
		httpError(w, 409, err.Error())
		return
	}
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to transition task", err)
		return
	}
	s.changed(scope)
	writeRedactedJSON(w, 200, t)
}
func (s *Server) coordinationTaskQuestion(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		AttemptID string `json:"attempt_id"`
		Text      string `json:"text"`
		Kind      string `json:"kind"`
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || req.AttemptID == "" || strings.TrimSpace(req.Text) == "" {
		httpError(w, 400, "attempt_id and text are required")
		return
	}
	req.Text = safeTaskText(req.Text)
	scope := coordinationScope(a)
	t, err := s.store.AskTaskQuestion(r.Context(), scope, id, req.AttemptID, req.Text, req.Kind, taskWorker(r, a), func(_ string, t *store.Task) *store.Intent {
		return taskNotice(r, a, t, taskCreator(t), "has a question: "+req.Text)
	})
	if errors.Is(err, store.ErrTaskFenced) {
		httpError(w, 409, "Attempt is stale or fenced")
		return
	}
	if errors.Is(err, store.ErrTaskTransition) {
		httpError(w, 409, err.Error())
		return
	}
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to save task question", err)
		return
	}
	s.changed(scope)
	writeRedactedJSON(w, 200, t)
}

// taskManaged: in a team, acting on a task (answering it, recovering it) is for its
// creator or reviewer, or a role that may act on teammates' agents.
func (s *Server) taskManaged(w http.ResponseWriter, r *http.Request, a Agent, id, perm string) bool {
	if a.Team == nil || a.teamCan(perm) {
		return true
	}
	t, err := s.store.GetTask(r.Context(), coordinationScope(a), id)
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return false
	}
	if err != nil {
		taskInternalError(w, "Failed to read task", err)
		return false
	}
	if s.taskReviewer(a, t) || (t.Reviewer != nil && a.UserID != nil && *t.Reviewer == a.UserID.String()) {
		return true
	}
	httpError(w, http.StatusForbidden, "Only the task's creator or reviewer, or a role that manages teammates' agents, can do this")
	return false
}
func (s *Server) coordinationTaskAnswer(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.humanSession(w, a) {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		Answer    string `json:"answer"`
		AttemptID string `json:"attempt_id"`
	}
	if !s.taskManaged(w, r, a, id, permCoordDecisionDelegated) {
		return
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || strings.TrimSpace(req.Answer) == "" || strings.TrimSpace(req.AttemptID) == "" {
		httpError(w, 400, "answer and attempt_id are required")
		return
	}
	req.Answer = safeTaskText(req.Answer)
	actor := taskActor(a, "")
	scope := coordinationScope(a)
	t, err := s.store.AnswerTaskQuestion(r.Context(), scope, id, req.AttemptID, req.Answer, actor)
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		writeRedactedJSON(w, 409, map[string]any{"error": "stale_attempt", "current_attempt_id": tCurrentAttempt(s, r, scope, id)})
		return
	}
	if errors.Is(err, store.ErrTaskTransition) {
		httpError(w, 409, err.Error())
		return
	}
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to answer task question", err)
		return
	}
	s.changed(t.ScopeKey)
	writeRedactedJSON(w, 200, t)
}
func (s *Server) coordinationTaskReview(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		Decision  string `json:"decision"`
		AttemptID string `json:"attempt_id"`
		Note      string `json:"note"`
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || (req.Decision != "approve" && req.Decision != "changes") {
		httpError(w, 400, "decision must be approve or changes")
		return
	}
	if strings.TrimSpace(req.AttemptID) == "" {
		httpError(w, 400, "attempt_id is required")
		return
	}
	req.Note = safeTaskText(req.Note)
	scope := coordinationScope(a)
	t, err := s.store.GetTask(r.Context(), scope, id)
	if err != nil {
		httpError(w, 404, "Task not found")
		return
	}
	byAgent := agentReviewer(r, a, t, req.Decision)
	if !byAgent && !s.humanSession(w, a) {
		return
	}
	if !byAgent && !s.taskCanReview(a, t) {
		httpError(w, 403, "Only the configured reviewer, task owner, or team owner/admin may review")
		return
	}
	to := "approved"
	if req.Decision == "changes" {
		to = "changes_requested"
	}
	updated, err := s.store.TransitionTask(r.Context(), scope, id, store.TaskWorkerIdentity{}, to, req.Note, nil, req.AttemptID, taskActor(a, taskSession(r, a)), func(_ string, t *store.Task) *store.Intent {
		verdict := "was approved"
		if to == "changes_requested" {
			verdict = "needs changes"
		}
		if req.Note != "" {
			verdict += ": " + req.Note
		}
		return taskNotice(r, a, t, taskWorkerSession(t), verdict+".")
	}, func(_ string, t *store.Task) *store.Intent {
		// Keep the reviewer's note in the worker's inbox. The creator
		// only needs the outcome, and may already be the worker.
		if t.State != "approved" || t.Review != "agent" || taskCreator(t) == taskWorkerSession(t) {
			return nil
		}
		return taskNotice(r, a, t, taskCreator(t), "was approved by a person.")
	})
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		writeRedactedJSON(w, 409, map[string]any{"error": "stale_attempt", "current_attempt_id": tCurrentAttempt(s, r, scope, id)})
		return
	}
	if errors.Is(err, store.ErrTaskTransition) {
		httpError(w, 409, err.Error())
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to review task", err)
		return
	}
	s.changed(scope)
	writeRedactedJSON(w, 200, updated)
}
func (s *Server) coordinationTaskRecover(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.humanSession(w, a) {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		Action    string  `json:"action"`
		AttemptID *string `json:"attempt_id"`
		Note      string  `json:"note"`
	}
	if !s.taskManaged(w, r, a, id, permCoordStopManaged) {
		return
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || req.AttemptID == nil || (req.Action != "cancel" && strings.TrimSpace(*req.AttemptID) == "") {
		httpError(w, 400, "attempt_id is required for recovery")
		return
	}
	req.Note = safeTaskText(req.Note)
	scope := coordinationScope(a)
	t, err := s.store.RecoverTask(r.Context(), scope, id, req.Action, *req.AttemptID, req.Note, taskActor(a, ""))
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		writeRedactedJSON(w, 409, map[string]any{"error": "stale_attempt", "current_attempt_id": tCurrentAttempt(s, r, scope, id)})
		return
	}
	if errors.Is(err, store.ErrTaskRetryLimit) {
		httpError(w, 409, err.Error())
		return
	}
	if errors.Is(err, store.ErrTaskTransition) {
		httpError(w, 409, err.Error())
		return
	}
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to recover task", err)
		return
	}
	s.changed(scope)
	writeRedactedJSON(w, 200, t)
}
func tCurrentAttempt(s *Server, r *http.Request, scope, id string) any {
	t, err := s.store.GetTask(r.Context(), scope, id)
	if err != nil || t.CurrentAttempt == "" {
		return nil
	}
	return t.CurrentAttempt
}
func (s *Server) coordinationTaskEvents(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	events, err := s.store.TaskEvents(r.Context(), coordinationScope(a), id)
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to list task events", err)
		return
	}
	writeRedactedJSON(w, 200, map[string]any{"events": events, "next": nil})
}

func (s *Server) coordinationTaskGraph(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	nodes, edges, err := s.store.TaskGraph(r.Context(), coordinationScope(a), r.URL.Query().Get("repo"))
	if err != nil {
		taskInternalError(w, "Failed to read task graph", err)
		return
	}
	writeRedactedJSON(w, 200, map[string]any{"nodes": nodes, "edges": edges})
}

func (s *Server) coordinationTaskUpdate(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		After            *[]string               `json:"after"`
		Requires         *store.TaskRequirements `json:"requires"`
		Paths            *[]string               `json:"paths"`
		Assignee         *string                 `json:"assignee"`
		ExpectedAssignee *string                 `json:"expected_assignee"`
		ExpectedRevision *int64                  `json:"expected_assignment_revision"`
		RequireReady     bool                    `json:"require_ready"`
		Machine          json.RawMessage         `json:"machine"`
		PRURL            *string                 `json:"pr_url"`
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, 400, "invalid task update")
		return
	}
	if req.RequireReady && req.ExpectedAssignee == nil {
		httpError(w, 400, "require_ready requires expected_assignee")
		return
	}
	if req.ExpectedRevision != nil && req.ExpectedAssignee == nil {
		httpError(w, 400, "expected_assignment_revision requires expected_assignee")
		return
	}
	if req.ExpectedAssignee != nil && req.Assignee == nil {
		httpError(w, 400, "expected_assignee requires an assignee")
		return
	}
	if req.PRURL != nil {
		// Linking a PR lets the task finish when the PR merges or closes (#324).
		if req.Assignee != nil || len(req.Machine) > 0 || req.After != nil || req.Requires != nil || req.Paths != nil {
			httpError(w, 400, "pr_url cannot be combined with other task updates")
			return
		}
		url := strings.TrimSpace(*req.PRURL)
		if !taskPRURL.MatchString(url) {
			httpError(w, 400, "pr_url must be a GitHub pull request URL")
			return
		}
		t, err := s.store.LinkTaskPR(r.Context(), coordinationScope(a), id, url, taskActor(a, taskSession(r, a)))
		if errors.Is(err, store.ErrTaskNotFound) {
			httpError(w, 404, "Task not found")
			return
		}
		if err != nil {
			taskInternalError(w, "Failed to link pull request", err)
			return
		}
		s.changed(t.ScopeKey)
		writeRedactedJSON(w, 200, t)
		return
	}
	assignmentUpdate := req.Assignee != nil || len(req.Machine) > 0
	dependencyUpdate := req.After != nil || req.Requires != nil || req.Paths != nil
	if assignmentUpdate && dependencyUpdate {
		httpError(w, 400, "assignment fields cannot be combined with dependency or path updates")
		return
	}
	if assignmentUpdate {
		if req.Assignee == nil && len(req.Machine) == 0 {
			httpError(w, 400, "assignee or machine is required")
			return
		}
		if req.Assignee != nil {
			assignee := safeTaskText(strings.TrimSpace(*req.Assignee))
			if assignee == "" {
				httpError(w, 400, "assignee must be non-empty")
				return
			}
			req.Assignee = &assignee
		}
		machineSet := len(req.Machine) > 0
		var machine *string
		if machineSet && string(req.Machine) != "null" {
			var value string
			if json.Unmarshal(req.Machine, &value) != nil || strings.TrimSpace(value) == "" {
				httpError(w, 400, "machine must be a non-empty string or null")
				return
			}
			value = safeTaskText(strings.TrimSpace(value))
			machine = &value
		}
		cond := store.TaskAssignmentConditions{
			ExpectedAssignee: req.ExpectedAssignee,
			ExpectedRevision: req.ExpectedRevision,
			RequireReady:     req.RequireReady,
		}
		t, err := s.store.UpdateTaskAssignment(r.Context(), coordinationScope(a), id, req.Assignee, cond, machineSet, machine, taskActor(a, taskSession(r, a)))
		if errors.Is(err, store.ErrTaskClaimConflict) {
			httpError(w, 409, "Task assignment has changed")
			return
		}
		if errors.Is(err, store.ErrTaskNotFound) {
			httpError(w, 404, "Task not found")
			return
		}
		if errors.Is(err, store.ErrTaskTransition) {
			httpError(w, 409, "Only queued or ready tasks can be assigned")
			return
		}
		if err != nil {
			taskInternalError(w, "Failed to assign task", err)
			return
		}
		s.changed(t.ScopeKey)
		writeRedactedJSON(w, 200, t)
		return
	}
	if !dependencyUpdate {
		httpError(w, 400, "after, requires, paths, assignee, or machine are required")
		return
	}
	if req.After != nil {
		for i := range *req.After {
			(*req.After)[i] = safeTaskText((*req.After)[i])
		}
	}
	if req.Requires != nil {
		for i := range req.Requires.Repos {
			req.Requires.Repos[i] = safeTaskText(req.Requires.Repos[i])
		}
	}
	if req.Paths != nil {
		for i := range *req.Paths {
			(*req.Paths)[i] = safeTaskText((*req.Paths)[i])
		}
	}
	t, err := s.store.UpdateTaskDependencies(r.Context(), coordinationScope(a), id, req.After, req.Requires, req.Paths, taskActor(a, taskSession(r, a)))
	var cycle *store.TaskDependencyCycleError
	if errors.As(err, &cycle) {
		writeRedactedJSON(w, 400, map[string]any{"error": "dependency_cycle", "path": cycle.Path})
		return
	}
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task or dependency not found")
		return
	}
	if errors.Is(err, store.ErrTaskTransition) {
		httpError(w, 409, "Only queued or ready tasks can update dependencies")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to update task", err)
		return
	}
	s.changed(t.ScopeKey)
	writeRedactedJSON(w, 200, t)
}

func (s *Server) coordinationWorkerRegister(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	var worker store.CoordinationWorker
	if err := decodeRedactedJSON(body(r), &worker); err != nil || strings.TrimSpace(worker.WorkerID) == "" || strings.TrimSpace(worker.Machine) == "" || worker.SlotsFree < 0 {
		httpError(w, 400, "worker_id, machine, and non-negative slots_free are required")
		return
	}
	for _, tool := range worker.Tools {
		if tool.Kind != "codex" && tool.Kind != "claude" {
			httpError(w, 400, "tools.kind must be codex or claude")
			return
		}
	}
	worker.WorkerID = safeTaskText(worker.WorkerID)
	worker.Machine = safeTaskText(worker.Machine)
	worker.HeartbeatAt = time.Now().UTC()
	worker.LeaseExpiresAt = worker.HeartbeatAt.Add(90 * time.Second)
	for i := range worker.Tools {
		worker.Tools[i].Model = safeTaskText(worker.Tools[i].Model)
		worker.Tools[i].Sandbox = safeTaskText(worker.Tools[i].Sandbox)
	}
	for i := range worker.Repos {
		worker.Repos[i] = safeTaskText(worker.Repos[i])
	}
	if err := s.store.RegisterWorker(r.Context(), coordinationScope(a), worker); err != nil {
		taskInternalError(w, "Failed to register worker", err)
		return
	}
	s.changed(coordinationScope(a))
	writeRedactedJSON(w, 200, worker)
}
func (s *Server) coordinationWorkersList(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskReadAllowed(w, a) {
		return
	}
	workers, err := s.store.ListWorkers(r.Context(), coordinationScope(a))
	if err != nil {
		taskInternalError(w, "Failed to list workers", err)
		return
	}
	writeRedactedJSON(w, 200, map[string]any{"workers": workers})
}

func (s *Server) coordinationTaskLand(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	var req struct {
		AttemptID string `json:"attempt_id"`
	}
	if err = decodeRedactedJSON(body(r), &req); err != nil || req.AttemptID == "" {
		httpError(w, 400, "attempt_id is required")
		return
	}
	raw := make([]byte, 32)
	if _, err = rand.Read(raw); err != nil {
		taskInternalError(w, "Failed to create task export token", err)
		return
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	expires, err := s.store.BeginTaskLanding(r.Context(), coordinationScope(a), id, req.AttemptID, taskWorker(r, a), token)
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		writeRedactedJSON(w, 409, map[string]string{"error": "stale_attempt"})
		return
	}
	if errors.Is(err, store.ErrTaskExportForbidden) {
		httpError(w, 403, "Task is not approved for this attempt")
		return
	}
	if errors.Is(err, store.ErrTaskNotFound) {
		httpError(w, 404, "Task not found")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to authorize task landing", err)
		return
	}
	s.changed(coordinationScope(a))
	writeJSON(w, 200, map[string]any{"export_url": "/coordination/tasks/" + id + "/attempts/" + req.AttemptID + "/bundle", "token": token, "expires_at": expires.UTC()})
}

func (s *Server) coordinationTaskBundle(w http.ResponseWriter, r *http.Request) {
	id, err := taskID(r)
	if err != nil {
		httpError(w, 400, "Invalid task id")
		return
	}
	attemptID := r.PathValue("attempt_id")
	if s.taskBundles == nil {
		writeRedactedJSON(w, 501, map[string]string{"error": "not_available"})
		return
	}
	const prefix = "Bearer "
	authz := r.Header.Get("Authorization")
	if !strings.HasPrefix(authz, prefix) || strings.TrimSpace(strings.TrimPrefix(authz, prefix)) == "" {
		httpError(w, 403, "Task export token required")
		return
	}
	token := strings.TrimSpace(strings.TrimPrefix(authz, prefix))
	// Validate the bearer token before revealing whether the task has a different
	// current attempt. A valid token used against the wrong attempt gets 409.
	_, rangeToExport, err := s.store.ConsumeTaskExportToken(r.Context(), id, attemptID, token)
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		writeRedactedJSON(w, 409, map[string]string{"error": "stale_attempt"})
		return
	}
	if errors.Is(err, store.ErrTaskExportForbidden) || errors.Is(err, store.ErrTaskExportToken) {
		httpError(w, 403, "Task export token is invalid, expired, or used")
		return
	}
	if err != nil {
		taskInternalError(w, "Failed to authorize task bundle", err)
		return
	}
	bundle, err := s.taskBundles.Bundle(r.Context(), id, attemptID, rangeToExport.Base, rangeToExport.Commit)
	if err != nil {
		httpError(w, 502, "Hosted workspace bundle unavailable")
		return
	}
	defer bundle.Close()
	w.Header().Set("Content-Type", "application/x-git-bundle")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, bundle)
}
