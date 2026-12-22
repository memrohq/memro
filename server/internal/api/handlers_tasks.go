package api

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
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
	raw := r.Header.Get("X-Team-Id")
	if raw == "" {
		raw = r.URL.Query().Get("team_id")
	}
	if raw == "" {
		return a, true
	}
	id, err := uuid.Parse(raw)
	if err != nil {
		httpError(w, 400, "Invalid team id")
		return a, false
	}
	role, team, err := s.store.TeamAccess(r.Context(), id, *a.UserID)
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
	writeJSON(w, http.StatusForbidden, map[string]string{"error": "human_session_required"})
	return false
}
func (s *Server) taskReviewer(a Agent, t *store.Task) bool {
	if a.Team != nil {
		return a.teamCan(permPolicyManage)
	}
	return t.CreatedBy.Kind == "human" && a.UserID != nil && t.CreatedBy.UserID != nil && a.UserID.String() == *t.CreatedBy.UserID
}
func (s *Server) taskCanReview(r *http.Request, a Agent, t *store.Task) bool {
	if a.Via != "session" || a.UserID == nil {
		return false
	}
	if s.taskReviewer(a, t) {
		return true
	}
	session := taskSession(r, a)
	return t.Reviewer != nil && *t.Reviewer == session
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
		writeJSON(w, 200, map[string]any{"tasks": tasks})
		return
	}
	if !s.taskWriteAllowed(w, a) {
		return
	}
	var req struct {
		Repo        string                 `json:"repo"`
		Title       string                 `json:"title"`
		Brief       string                 `json:"brief"`
		After       []string               `json:"after"`
		Base        string                 `json:"base"`
		Machine     *string                `json:"machine"`
		Assignee    string                 `json:"assignee"`
		Reviewer    *string                `json:"reviewer"`
		Review      string                 `json:"review"`
		RetryPolicy store.TaskRetryPolicy  `json:"retry_policy"`
		Requires    store.TaskRequirements `json:"requires"`
		TestCommand *string                `json:"test_command"`
	}
	if err := decodeJSON(body(r), &req); err != nil || strings.TrimSpace(req.Repo) == "" || strings.TrimSpace(req.Title) == "" || strings.TrimSpace(req.Brief) == "" {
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
	if req.Review == "human" && req.Reviewer != nil && strings.TrimSpace(*req.Reviewer) == "" {
		httpError(w, 400, "reviewer must be a non-empty human session or null")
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
		v := strings.TrimSpace(*req.Reviewer)
		v = safeTaskText(v)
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
		req.RetryPolicy.MaxAttempts = 1
	}
	if req.RetryPolicy.MaxAttempts < 1 {
		httpError(w, 400, "retry_policy.max_attempts must be positive")
		return
	}
	createdBy := taskActor(a, taskSession(r, a))
	req.Title = safeTaskText(req.Title)
	req.Brief = safeTaskText(req.Brief)
	task := store.Task{ScopeKey: scope, TeamID: teamID(a), CreatedBy: createdBy, Repo: strings.TrimSpace(req.Repo), Title: strings.TrimSpace(req.Title), Brief: req.Brief, After: req.After, Base: req.Base, Machine: req.Machine, Assignee: req.Assignee, Reviewer: req.Reviewer, Review: req.Review, RetryPolicy: req.RetryPolicy, Requires: req.Requires, TestCommand: req.TestCommand}
	t, err := s.store.CreateTask(r.Context(), task)
	if errors.Is(err, store.ErrTaskDependency) {
		httpError(w, 400, err.Error())
		return
	}
	var cycle *store.TaskDependencyCycleError
	if errors.As(err, &cycle) {
		writeJSON(w, 400, map[string]any{"error": "dependency_cycle", "path": cycle.Path})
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
	writeJSON(w, 201, t)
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
	writeJSON(w, 200, t)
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
		IdempotencyKey string `json:"idempotency_key"`
	}
	if err = decodeJSON(body(r), &req); err != nil || strings.TrimSpace(req.Machine) == "" || strings.TrimSpace(req.Session) == "" || strings.TrimSpace(req.IdempotencyKey) == "" {
		httpError(w, 400, "machine, session, and idempotency_key are required")
		return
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
	} else if tool, _, ok := strings.Cut(req.Session, ":"); ok {
		kind = tool
	}
	scope := coordinationScope(a)
	t, err := s.store.ClaimTask(r.Context(), scope, id, req.Machine, req.Session, kind, req.IdempotencyKey)
	if errors.Is(err, store.ErrTaskClaimConflict) {
		httpError(w, 409, "Task is not ready, machine does not match, or another worker owns the claim")
		return
	}
	if errors.Is(err, store.ErrTaskNotCapable) {
		writeJSON(w, 409, map[string]string{"error": "not_capable"})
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
	writeJSON(w, 200, t)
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
	session := taskSession(r, a)
	t, err := s.store.HeartbeatTaskAttempt(r.Context(), coordinationScope(a), id, attempt, session)
	if errors.Is(err, store.ErrTaskFenced) {
		httpError(w, 409, "Attempt is stale or fenced")
		return
	}
	if err != nil {
		httpError(w, 404, "Task or attempt not found")
		return
	}
	s.changed(t.ScopeKey)
	writeJSON(w, 200, t)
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
	if err = decodeJSON(body(r), &req); err != nil || req.To == "" {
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
	if req.To == "completed" && req.MainCommit != "" {
		if req.Result == nil {
			existing, getErr := s.store.GetTask(r.Context(), coordinationScope(a), id)
			if getErr != nil || existing.Result == nil {
				httpError(w, 409, "verified task result is missing")
				return
			}
			copyResult := *existing.Result
			req.Result = &copyResult
		}
		req.Result.Commit = safeTaskText(req.MainCommit)
	}
	if req.To == "review_required" {
		if a.RunClaims == nil {
			if !s.humanSession(w, a) {
				return
			}
			candidate, readErr := s.store.GetTask(r.Context(), coordinationScope(a), id)
			if readErr != nil {
				httpError(w, 404, "Task not found")
				return
			}
			if !s.taskCanReview(r, a, candidate) {
				httpError(w, 403, "Only the configured human reviewer may submit dispatcher verification")
				return
			}
		}
	}
	if noteKind == "verification_failed" && a.RunClaims == nil && !s.humanSession(w, a) {
		return
	}
	if (req.To == "running" && noteKind == "verification_failed") || (req.To == "review_required" && req.Result != nil && req.Result.Verification != nil && req.Result.Verification.Tests.Status != "passed") {
		if req.AttemptID == "" {
			httpError(w, 400, "attempt_id is required for worker writes")
			return
		}
		scope := coordinationScope(a)
		updated, verifyErr := s.store.RecordVerificationFailure(r.Context(), scope, id, req.AttemptID, noteReason, note, req.Result)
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
		writeJSON(w, 200, updated)
		return
	}
	worker := req.To == "running" || req.To == "waiting_for_input" || req.To == "failed" || (req.To == "completed" && req.AttemptID != "")
	if req.To == "review_required" && req.AttemptID == "" {
		httpError(w, 400, "attempt_id is required for dispatcher verification")
		return
	}
	if worker && req.AttemptID == "" {
		httpError(w, 400, "attempt_id is required for worker writes")
		return
	}
	if !worker {
		if req.To != "completed" && req.To != "review_required" {
			httpError(w, 409, "Use claim, review, or recover for this lifecycle action")
			return
		}
		if req.To != "review_required" && !s.humanSession(w, a) {
			return
		}
		if req.To != "review_required" {
			task, readErr := s.store.GetTask(r.Context(), coordinationScope(a), id)
			if readErr != nil {
				httpError(w, 404, "Task not found")
				return
			}
			if !s.taskCanReview(r, a, task) {
				httpError(w, 403, "Only the configured human reviewer may land this task")
				return
			}
		}
	}
	actor := taskActor(a, taskSession(r, a))
	scope := coordinationScope(a)
	t, err := s.store.TransitionTask(r.Context(), scope, id, taskSession(r, a), req.To, note, req.Result, req.AttemptID, actor)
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
	writeJSON(w, 200, t)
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
	if err = decodeJSON(body(r), &req); err != nil || req.AttemptID == "" || strings.TrimSpace(req.Text) == "" {
		httpError(w, 400, "attempt_id and text are required")
		return
	}
	req.Text = safeTaskText(req.Text)
	scope := coordinationScope(a)
	t, err := s.store.AskTaskQuestion(r.Context(), scope, id, req.AttemptID, req.Text, req.Kind, taskSession(r, a))
	if errors.Is(err, store.ErrTaskFenced) {
		httpError(w, 409, "Attempt is stale or fenced")
		return
	}
	if errors.Is(err, store.ErrTaskTransition) {
		httpError(w, 409, err.Error())
		return
	}
	if err != nil {
		httpError(w, 404, "Task not found")
		return
	}
	s.changed(scope)
	writeJSON(w, 200, t)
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
	if err = decodeJSON(body(r), &req); err != nil || strings.TrimSpace(req.Answer) == "" {
		httpError(w, 400, "answer is required")
		return
	}
	req.Answer = safeTaskText(req.Answer)
	actor := taskActor(a, "")
	t, err := s.store.AnswerTaskQuestion(r.Context(), coordinationScope(a), id, req.AttemptID, req.Answer, actor)
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		httpError(w, 409, "Attempt is stale")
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
	writeJSON(w, 200, t)
}
func (s *Server) coordinationTaskReview(w http.ResponseWriter, r *http.Request) {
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
		Decision  string `json:"decision"`
		AttemptID string `json:"attempt_id"`
		Note      string `json:"note"`
	}
	if err = decodeJSON(body(r), &req); err != nil || (req.Decision != "approve" && req.Decision != "changes") {
		httpError(w, 400, "decision must be approve or changes")
		return
	}
	req.Note = safeTaskText(req.Note)
	scope := coordinationScope(a)
	t, err := s.store.GetTask(r.Context(), scope, id)
	if err != nil {
		httpError(w, 404, "Task not found")
		return
	}
	if !s.taskReviewer(a, t) && (t.Reviewer == nil || *t.Reviewer != taskSession(r, a)) {
		httpError(w, 403, "Only the configured human reviewer may review")
		return
	}
	to := "approved"
	if req.Decision == "changes" {
		to = "changes_requested"
	}
	updated, err := s.store.TransitionTask(r.Context(), scope, id, taskSession(r, a), to, req.Note, nil, "", taskActor(a, ""))
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		httpError(w, 409, "Attempt is stale")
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
	writeJSON(w, 200, updated)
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
		Action    string `json:"action"`
		AttemptID string `json:"attempt_id"`
		Note      string `json:"note"`
	}
	if err = decodeJSON(body(r), &req); err != nil {
		httpError(w, 400, "Invalid recovery request")
		return
	}
	req.Note = safeTaskText(req.Note)
	scope := coordinationScope(a)
	t, err := s.store.RecoverTask(r.Context(), scope, id, req.Action, req.AttemptID, req.Note, taskActor(a, ""))
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		writeJSON(w, 409, map[string]any{"error": "stale_attempt", "current_attempt_id": tCurrentAttempt(s, r, scope, id)})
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
	writeJSON(w, 200, t)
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
	writeJSON(w, 200, map[string]any{"events": events, "next": nil})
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
	writeJSON(w, 200, map[string]any{"nodes": nodes, "edges": edges})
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
		After    []string               `json:"after"`
		Requires store.TaskRequirements `json:"requires"`
	}
	if err = decodeJSON(body(r), &req); err != nil || req.After == nil {
		httpError(w, 400, "after and requires are required")
		return
	}
	for i := range req.After {
		req.After[i] = safeTaskText(req.After[i])
	}
	for i := range req.Requires.Repos {
		req.Requires.Repos[i] = safeTaskText(req.Requires.Repos[i])
	}
	t, err := s.store.UpdateTaskDependencies(r.Context(), coordinationScope(a), id, req.After, req.Requires, taskActor(a, taskSession(r, a)))
	var cycle *store.TaskDependencyCycleError
	if errors.As(err, &cycle) {
		writeJSON(w, 400, map[string]any{"error": "dependency_cycle", "path": cycle.Path})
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
	writeJSON(w, 200, t)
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
	if err := decodeJSON(body(r), &worker); err != nil || strings.TrimSpace(worker.WorkerID) == "" || strings.TrimSpace(worker.Machine) == "" || worker.SlotsFree < 0 {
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
	writeJSON(w, 200, worker)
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
	writeJSON(w, 200, map[string]any{"workers": workers})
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
	if err = decodeJSON(body(r), &req); err != nil || req.AttemptID == "" {
		httpError(w, 400, "attempt_id is required")
		return
	}
	raw := make([]byte, 32)
	if _, err = rand.Read(raw); err != nil {
		taskInternalError(w, "Failed to create task export token", err)
		return
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	expires, err := s.store.BeginTaskLanding(r.Context(), coordinationScope(a), id, req.AttemptID, taskSession(r, a), token)
	if errors.Is(err, store.ErrTaskStaleAttempt) {
		writeJSON(w, 409, map[string]string{"error": "stale_attempt"})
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
		writeJSON(w, 501, map[string]string{"error": "not_available"})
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
		writeJSON(w, 409, map[string]string{"error": "stale_attempt"})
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
