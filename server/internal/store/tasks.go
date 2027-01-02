// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/memrohq/memro/server/internal/metrics"
)

var (
	ErrTaskNotFound        = errors.New("task not found")
	ErrTaskTransition      = errors.New("illegal task transition")
	ErrTaskDependency      = errors.New("invalid task dependency")
	ErrTaskFenced          = errors.New("attempt is stale or fenced")
	ErrTaskClaimConflict   = errors.New("task claim conflict")
	ErrTaskStaleAttempt    = errors.New("stale attempt")
	ErrTaskRetryLimit      = errors.New("task retry limit reached")
	ErrTaskDependencyCycle = errors.New("task dependency cycle")
	ErrTaskNotCapable      = errors.New("worker is not capable")
	ErrTaskExportForbidden = errors.New("task export is not authorized")
	ErrTaskExportToken     = errors.New("task export token is invalid, expired, or used")
)

const TaskAttemptLease = 5 * time.Minute

type TaskActor struct {
	Kind    string  `json:"kind"`
	UserID  *string `json:"user_id"`
	Name    *string `json:"name"`
	Session *string `json:"session"`
}
type TaskWorker struct {
	Machine string `json:"machine"`
	Session string `json:"session"`
	Kind    string `json:"kind"`
}

// TaskWorkerIdentity is internal to the request and never serialized in an
// event or task. Multiple workers may share a credential or a session label.
type TaskWorkerIdentity struct {
	Session   string
	Principal string
	UserID    string
}
type TaskAttempt struct {
	AttemptID      string     `json:"attempt_id"`
	Worker         TaskWorker `json:"worker"`
	ClaimedAt      time.Time  `json:"claimed_at"`
	HeartbeatAt    time.Time  `json:"heartbeat_at"`
	LeaseExpiresAt time.Time  `json:"lease_expires_at"`
}
type TaskRetryPolicy struct {
	MaxAttempts int      `json:"max_attempts"`
	On          []string `json:"on"`
}
type TaskQuestion struct {
	Text       string            `json:"text"`
	Kind       string            `json:"kind"`
	AskedAt    time.Time         `json:"asked_at"`
	AskedBy    TaskQuestionActor `json:"asked_by"`
	Answer     *string           `json:"answer"`
	AnsweredAt *time.Time        `json:"answered_at"`
	AnsweredBy *TaskActor        `json:"answered_by"`
}
type TaskQuestionActor struct {
	Kind      string  `json:"kind"`
	UserID    *string `json:"user_id"`
	Name      *string `json:"name"`
	Session   *string `json:"session"`
	AttemptID *string `json:"attempt_id"`
}
type TaskTestResult struct {
	Command  string `json:"command"`
	Status   string `json:"status"`
	ExitCode *int   `json:"exit_code"`
	Summary  string `json:"summary"`
}
type TaskResult struct {
	Branch       string            `json:"branch"`
	Commit       string            `json:"commit"`
	PRURL        *string           `json:"pr_url"`
	Tests        TaskTestResult    `json:"tests"`
	Summary      string            `json:"summary"`
	Verification *TaskVerification `json:"verification"`
}
type TaskVerification struct {
	Commit       string         `json:"commit"`
	Base         string         `json:"base"`
	IsDescendant bool           `json:"is_descendant"`
	DiffFiles    []string       `json:"diff_files"`
	Tests        TaskTestResult `json:"tests"`
	VerifiedBy   string         `json:"verified_by"`
	At           time.Time      `json:"at"`
	SelfReported bool           `json:"self_reported,omitempty"`
}
type TaskRequirements struct {
	Tool      *string  `json:"tool"`
	Repos     []string `json:"repos"`
	CanCommit *bool    `json:"can_commit"`
}
type WorkerTool struct {
	Kind      string `json:"kind"`
	Model     string `json:"model"`
	CanCommit bool   `json:"can_commit"`
	Sandbox   string `json:"sandbox"`
}
type CoordinationWorker struct {
	WorkerID       string       `json:"worker_id"`
	Machine        string       `json:"machine"`
	Tools          []WorkerTool `json:"tools"`
	Repos          []string     `json:"repos"`
	SlotsFree      int          `json:"slots_free"`
	HeartbeatAt    time.Time    `json:"heartbeat_at"`
	LeaseExpiresAt time.Time    `json:"lease_expires_at"`
}
type Task struct {
	AssignmentRevision int64            `json:"assignment_revision"`
	ID                 string           `json:"id"`
	Repo               string           `json:"repo"`
	Paths              []string         `json:"paths"`
	Title              string           `json:"title"`
	Brief              string           `json:"brief"`
	State              string           `json:"state"`
	After              []string         `json:"after"`
	Base               string           `json:"base"`
	Assignee           string           `json:"assignee"`
	Machine            *string          `json:"machine"`
	Review             string           `json:"review"`
	Reviewer           *string          `json:"reviewer"`
	RetryPolicy        TaskRetryPolicy  `json:"retry_policy"`
	TestCommand        *string          `json:"test_command"`
	Requires           TaskRequirements `json:"requires"`
	Attempt            *TaskAttempt     `json:"attempt"`
	Question           *TaskQuestion    `json:"question"`
	Result             *TaskResult      `json:"result"`
	BlockedReason      *string          `json:"blocked_reason"`
	CreatedBy          TaskActor        `json:"created_by"`
	CreatedAt          time.Time        `json:"created_at"`
	UpdatedAt          time.Time        `json:"updated_at"`
	ScopeKey           string           `json:"-"`
	TeamID             *uuid.UUID       `json:"-"`
	CurrentAttempt     string           `json:"-"`
	Overlaps           []TaskOverlap    `json:"overlaps,omitempty"`
}
type TaskEvent struct {
	ID        string    `json:"id"`
	TaskID    string    `json:"task_id"`
	AttemptID *string   `json:"attempt_id"`
	Type      string    `json:"type"`
	From      *string   `json:"from"`
	To        *string   `json:"to"`
	Actor     TaskActor `json:"actor"`
	Note      string    `json:"note"`
	At        time.Time `json:"at"`
}
type TaskBundleRange struct {
	Base   string
	Commit string
}

func newTaskID(prefix string) string { return prefix + strings.ReplaceAll(uuid.NewString(), "-", "") }
func actorJSON(a TaskActor) []byte   { b, _ := json.Marshal(a); return b }
func strPtr(s string) *string        { return &s }
func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// TaskTransitionTable is the single lifecycle definition. Claim and recovery
// use their own atomic methods; this table also drives transition tests.
var TaskTransitionTable = map[string][]string{
	"queued":            {"ready", "blocked", "cancelled"},
	"ready":             {"claimed", "cancelled"},
	"claimed":           {"running", "needs_attention", "failed"},
	"running":           {"waiting_for_input", "review_required", "needs_attention", "failed"},
	"waiting_for_input": {"running", "needs_attention"},
	"review_required":   {"changes_requested", "approved"},
	"changes_requested": {"running", "needs_attention"},
	"approved":          {"landing"},
	"landing":           {"completed", "failed", "needs_attention"},
	"blocked":           {"cancelled"},
	"failed":            {"cancelled"},
	"needs_attention":   {"running", "waiting_for_input", "ready", "cancelled"},
}

func legalTaskTransition(from, to string) bool {
	for _, next := range TaskTransitionTable[from] {
		if next == to {
			return true
		}
	}
	return false
}

const taskColumns = `id,scope_key,team_id,repo,paths,title,brief,state,after_tasks,base,assignee,machine,review,reviewer,retry_policy,requires,test_command,question,result,blocked_reason,created_by,current_attempt_id,created_at,updated_at,assignment_revision`

func scanTask(row pgx.Row) (*Task, string, error) {
	t := new(Task)
	var deps, policy, requires, question, result, creator []byte
	var attemptID *string
	err := row.Scan(&t.ID, &t.ScopeKey, &t.TeamID, &t.Repo, &t.Paths, &t.Title, &t.Brief, &t.State, &deps, &t.Base, &t.Assignee, &t.Machine, &t.Review, &t.Reviewer, &policy, &requires, &t.TestCommand, &question, &result, &t.BlockedReason, &creator, &attemptID, &t.CreatedAt, &t.UpdatedAt, &t.AssignmentRevision)
	if err != nil {
		return nil, "", err
	}
	if err = json.Unmarshal(deps, &t.After); err != nil {
		return nil, "", err
	}
	if t.Paths == nil {
		t.Paths = []string{}
	}
	if t.After == nil {
		t.After = []string{}
	}
	if err = json.Unmarshal(policy, &t.RetryPolicy); err != nil {
		return nil, "", err
	}
	if err = json.Unmarshal(requires, &t.Requires); err != nil {
		return nil, "", err
	}
	if t.RetryPolicy.On == nil {
		t.RetryPolicy.On = []string{}
	}
	if err = json.Unmarshal(creator, &t.CreatedBy); err != nil {
		return nil, "", err
	}
	if len(question) > 0 && string(question) != "null" {
		t.Question = new(TaskQuestion)
		if err = json.Unmarshal(question, t.Question); err != nil {
			return nil, "", err
		}
	}
	if len(result) > 0 && string(result) != "null" {
		t.Result = new(TaskResult)
		if err = json.Unmarshal(result, t.Result); err != nil {
			return nil, "", err
		}
	}
	t.CurrentAttempt = deref(attemptID)
	return t, t.CurrentAttempt, nil
}
func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
func (s *Store) appendTaskEvent(ctx context.Context, q interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}, taskID, scope, kind string, attemptID *string, actor TaskActor, from, to *string, note string) error {
	// Expiry and recovery can share a transaction. NOW() would give both
	// events the same timestamp and leave their order to random event IDs.
	_, err := q.Exec(ctx, `INSERT INTO coordination_task_events(id,task_id,scope_key,who,event_type,attempt_id,actor,from_state,to_state,note,occurred_at)
		VALUES($1,$2,$3,COALESCE(($4::jsonb)->>'session',($4::jsonb)->>'user_id','system'),$5,$6,$4::jsonb,$7,$8,$9,clock_timestamp())`, newTaskID("evt_"), taskID, scope, actorJSON(actor), kind, attemptID, from, to, note)
	return err
}

func (s *Store) CreateTask(ctx context.Context, t Task) (*Task, error) {
	if t.ID == "" {
		t.ID = newTaskID("tsk_")
	}
	if t.Requires.Tool == nil && strings.HasPrefix(t.Assignee, "any:") {
		tool := strings.TrimPrefix(t.Assignee, "any:")
		t.Requires.Tool = &tool
	}
	if t.Review == "" {
		t.Review = "human"
	}
	if t.RetryPolicy.MaxAttempts < 1 {
		t.RetryPolicy.MaxAttempts = 2
	}
	if t.RetryPolicy.On == nil {
		t.RetryPolicy.On = []string{}
	}
	if t.After == nil {
		t.After = []string{}
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task-scope:'||$1,0))`, t.ScopeKey); err != nil {
		return nil, err
	}
	if path, cycleErr := dependencyCycleTx(ctx, tx, t.ScopeKey, t.ID, t.After); cycleErr != nil {
		return nil, cycleErr
	} else if len(path) > 0 {
		return nil, &TaskDependencyCycleError{Path: path}
	}
	state := "ready"
	for _, dep := range t.After {
		if strings.HasPrefix(dep, "pr:") {
			ref := strings.TrimPrefix(dep, "pr:")
			i := strings.LastIndex(ref, "#")
			n, e := strconv.Atoi(ref[i+1:])
			if i <= 0 || i == len(ref)-1 || e != nil || n < 1 {
				return nil, fmt.Errorf("%w: %q", ErrTaskDependency, dep)
			}
			state = "queued"
			continue
		}
		var depState string
		var raw []byte
		if err = tx.QueryRow(ctx, `SELECT state,result FROM coordination_tasks WHERE scope_key=$1 AND id=$2`, t.ScopeKey, dep).Scan(&depState, &raw); errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrTaskNotFound
		} else if err != nil {
			return nil, err
		}
		if depState == "failed" || depState == "cancelled" || depState == "blocked" {
			state = "blocked"
			t.BlockedReason = strPtr("dependency " + dep + " is " + depState)
			continue
		}
		if depState != "completed" {
			state = "queued"
			continue
		}
		var result TaskResult
		if json.Unmarshal(raw, &result) != nil || result.Commit == "" {
			return nil, errors.New("completed dependency has no commit")
		}
		t.Base = result.Commit
	}
	deps, _ := json.Marshal(t.After)
	policy, _ := json.Marshal(t.RetryPolicy)
	requires, _ := json.Marshal(t.Requires)
	question, _ := json.Marshal(t.Question)
	result, _ := json.Marshal(t.Result)
	creator := actorJSON(t.CreatedBy)
	ownerID := t.ScopeKey
	t.Paths = NormalizeTaskPaths(t.Repo, t.Paths)
	_, err = tx.Exec(ctx, `INSERT INTO coordination_tasks(id,scope_key,team_id,owner_id,repo,paths,title,brief,state,after_tasks,base,assignee,machine,review,reviewer,retry_policy,requires,test_command,question,result,blocked_reason,created_by)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`, t.ID, t.ScopeKey, t.TeamID, ownerID, t.Repo, t.Paths, t.Title, t.Brief, state, deps, t.Base, t.Assignee, t.Machine, t.Review, t.Reviewer, policy, requires, t.TestCommand, question, result, t.BlockedReason, creator)
	if err != nil {
		return nil, err
	}
	if err = s.appendTaskEvent(ctx, tx, t.ID, t.ScopeKey, "created", nil, t.CreatedBy, nil, strPtr(state), ""); err != nil {
		return nil, err
	}
	if t.Assignee != "" {
		if err = s.appendTaskEvent(ctx, tx, t.ID, t.ScopeKey, "assigned", nil, t.CreatedBy, nil, nil, t.Assignee); err != nil {
			return nil, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.GetTask(ctx, t.ScopeKey, t.ID)
}

type TaskDependencyCycleError struct{ Path []string }

func (e *TaskDependencyCycleError) Error() string { return ErrTaskDependencyCycle.Error() }
func (e *TaskDependencyCycleError) Unwrap() error { return ErrTaskDependencyCycle }

func dependencyCycleTx(ctx context.Context, tx pgx.Tx, scope, candidate string, after []string) ([]string, error) {
	graph := map[string][]string{}
	rows, err := tx.Query(ctx, `SELECT id,after_tasks FROM coordination_tasks WHERE scope_key=$1`, scope)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var id string
		var raw []byte
		if err = rows.Scan(&id, &raw); err != nil {
			rows.Close()
			return nil, err
		}
		var deps []string
		_ = json.Unmarshal(raw, &deps)
		graph[id] = deps
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	graph[candidate] = after
	var find func(string, map[string]bool) ([]string, bool)
	find = func(id string, seen map[string]bool) ([]string, bool) {
		if id == candidate && seen[id] {
			return []string{id}, true
		}
		if seen[id] {
			return nil, false
		}
		seen[id] = true
		for _, dep := range graph[id] {
			if strings.HasPrefix(dep, "pr:") {
				continue
			}
			if path, ok := find(dep, seen); ok {
				return append([]string{id}, path...), true
			}
		}
		delete(seen, id)
		return nil, false
	}
	for _, dep := range after {
		if strings.HasPrefix(dep, "pr:") {
			continue
		}
		if path, ok := find(dep, map[string]bool{candidate: true}); ok {
			return append([]string{candidate}, path...), nil
		}
	}
	return nil, nil
}

type TaskGraphNode struct {
	ID    string `json:"id"`
	State string `json:"state"`
}
type TaskGraphEdge struct {
	From string `json:"from"`
	To   string `json:"to"`
}

func (s *Store) TaskGraph(ctx context.Context, scope, repo string) ([]TaskGraphNode, []TaskGraphEdge, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id,state,after_tasks FROM coordination_tasks WHERE scope_key=$1 AND ($2='' OR repo=$2) ORDER BY id`, scope, repo)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	nodes := []TaskGraphNode{}
	edges := []TaskGraphEdge{}
	for rows.Next() {
		var n TaskGraphNode
		var raw []byte
		if err = rows.Scan(&n.ID, &n.State, &raw); err != nil {
			return nil, nil, err
		}
		nodes = append(nodes, n)
		var deps []string
		_ = json.Unmarshal(raw, &deps)
		for _, d := range deps {
			if !strings.HasPrefix(d, "pr:") {
				edges = append(edges, TaskGraphEdge{From: d, To: n.ID})
			}
		}
	}
	return nodes, edges, rows.Err()
}

func (s *Store) UpdateTaskDependencies(ctx context.Context, scope, id string, after *[]string, requires *TaskRequirements, paths *[]string, actor TaskActor) (*Task, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task-scope:'||$1,0))`, scope); err != nil {
		return nil, err
	}
	t, _, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if t.State != "queued" && t.State != "ready" {
		return nil, ErrTaskTransition
	}
	depsValue := t.After
	if after != nil {
		depsValue = *after
	}
	requiresValue := t.Requires
	if requires != nil {
		requiresValue = *requires
	}
	pathsValue := t.Paths
	if paths != nil {
		pathsValue = NormalizeTaskPaths(t.Repo, *paths)
	}
	if requiresValue.Tool == nil && strings.HasPrefix(t.Assignee, "any:") {
		tool := strings.TrimPrefix(t.Assignee, "any:")
		requiresValue.Tool = &tool
	}
	if path, e := dependencyCycleTx(ctx, tx, scope, id, depsValue); e != nil {
		return nil, e
	} else if len(path) > 0 {
		return nil, &TaskDependencyCycleError{Path: path}
	}
	state := "ready"
	var blocked *string
	var base string
	for _, dep := range depsValue {
		if strings.HasPrefix(dep, "pr:") {
			state = "queued"
			continue
		}
		var ds string
		var raw []byte
		e := tx.QueryRow(ctx, `SELECT state,result FROM coordination_tasks WHERE scope_key=$1 AND id=$2`, scope, dep).Scan(&ds, &raw)
		if errors.Is(e, pgx.ErrNoRows) {
			return nil, ErrTaskNotFound
		}
		if e != nil {
			return nil, e
		}
		if ds == "failed" || ds == "cancelled" || ds == "blocked" {
			state = "blocked"
			blocked = strPtr("dependency " + dep + " is " + ds)
		} else if ds != "completed" && state != "blocked" {
			state = "queued"
		} else if ds == "completed" {
			var res TaskResult
			_ = json.Unmarshal(raw, &res)
			base = res.Commit
		}
	}
	deps, _ := json.Marshal(depsValue)
	req, _ := json.Marshal(requiresValue)
	from := t.State
	_, err = tx.Exec(ctx, `UPDATE coordination_tasks SET after_tasks=$3,requires=$4,paths=$5,state=$6,base=CASE WHEN $6='ready' AND $7<>'' THEN $7 ELSE base END,blocked_reason=$8,updated_at=NOW() WHERE id=$1 AND scope_key=$2`, id, scope, deps, req, pathsValue, state, base, blocked)
	if err != nil {
		return nil, err
	}
	if err = s.appendTaskEvent(ctx, tx, id, scope, "state_changed", nil, actor, &from, &state, "dependencies, requirements, or paths updated"); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.GetTask(ctx, scope, id)
}

func (s *Store) RegisterWorker(ctx context.Context, scope string, w CoordinationWorker) error {
	if w.WorkerID == "" || w.Machine == "" || w.SlotsFree < 0 {
		return errors.New("invalid worker")
	}
	if w.Tools == nil {
		w.Tools = []WorkerTool{}
	}
	if w.Repos == nil {
		w.Repos = []string{}
	}
	tools, _ := json.Marshal(w.Tools)
	repos, _ := json.Marshal(w.Repos)
	w.HeartbeatAt = time.Now().UTC()
	w.LeaseExpiresAt = w.HeartbeatAt.Add(90 * time.Second)
	_, err := s.Pool.Exec(ctx, `INSERT INTO coordination_workers(scope_key,worker_id,machine,tools,repos,slots_free,heartbeat_at,lease_expires_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(scope_key,worker_id) DO UPDATE SET machine=EXCLUDED.machine,tools=EXCLUDED.tools,repos=EXCLUDED.repos,slots_free=EXCLUDED.slots_free,heartbeat_at=EXCLUDED.heartbeat_at,lease_expires_at=EXCLUDED.lease_expires_at`, scope, w.WorkerID, w.Machine, tools, repos, w.SlotsFree, w.HeartbeatAt, w.LeaseExpiresAt)
	return err
}
func (s *Store) ListWorkers(ctx context.Context, scope string) ([]CoordinationWorker, error) {
	rows, err := s.Pool.Query(ctx, `SELECT worker_id,machine,tools,repos,slots_free,heartbeat_at,lease_expires_at FROM coordination_workers WHERE scope_key=$1 AND lease_expires_at>NOW() ORDER BY worker_id`, scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []CoordinationWorker{}
	for rows.Next() {
		var w CoordinationWorker
		var tools, repos []byte
		if err = rows.Scan(&w.WorkerID, &w.Machine, &tools, &repos, &w.SlotsFree, &w.HeartbeatAt, &w.LeaseExpiresAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(tools, &w.Tools)
		_ = json.Unmarshal(repos, &w.Repos)
		out = append(out, w)
	}
	return out, rows.Err()
}

func loadTaskAttempt(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, t *Task, attemptID string) error {
	if attemptID == "" {
		t.Attempt = nil
		return nil
	}
	a := new(TaskAttempt)
	var kind string
	err := q.QueryRow(ctx, `SELECT id,machine,session,kind,created_at,heartbeat_at,lease_expires_at FROM coordination_task_attempts WHERE id=$1 AND task_id=$2`, attemptID, t.ID).Scan(&a.AttemptID, &a.Worker.Machine, &a.Worker.Session, &kind, &a.ClaimedAt, &a.HeartbeatAt, &a.LeaseExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	a.Worker.Kind = kind
	t.Attempt = a
	return nil
}
func (s *Store) GetTask(ctx context.Context, scope, id string) (*Task, error) {
	if err := s.expireTaskLease(ctx, scope, id); err != nil {
		return nil, err
	}
	return readTask(ctx, s.Pool, scope, id)
}

func readTask(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, scope, id string) (*Task, error) {
	t, attemptID, err := scanTask(q.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if err = loadTaskAttempt(ctx, q, t, attemptID); err != nil {
		return nil, err
	}
	return t, nil
}

// TaskNotice formats an inbox message from the prior state and updated
// task under the same lock. It must not perform I/O. Return nil when
// there is no agent recipient.
type TaskNotice func(from string, task *Task) *Intent

// Read before commit so the response, events and notices all refer to the
// same attempt, even when another worker acts immediately after commit.
func commitTaskWithNotices(ctx context.Context, tx pgx.Tx, scope, id, from string, notices []TaskNotice) (*Task, error) {
	t, err := readTask(ctx, tx, scope, id)
	if err != nil {
		return nil, err
	}
	for _, build := range notices {
		n := build(from, t)
		if n == nil {
			continue
		}
		// Each successful state change owns its message. No time-window
		// deduplication: two successive correction rounds can have the same text.
		if _, err = tx.Exec(ctx, `INSERT INTO coordination_intents
			(id, scope_key, resource, agent_id, session, intent, created_at, expires_at, from_person)
			VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW() + INTERVAL '2 hours', FALSE)`,
			uuid.New(), scope, NormalizeResource(n.Resource), n.AgentID, sessionOrDefault(n.Session), n.Intent); err != nil {
			return nil, fmt.Errorf("save task inbox notice: %w", err)
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return t, nil
}

// TasksReadyAt is when a ready task this machine's agents could start last
// changed, so the machine starts it now instead of at its next timed check (#544).
// Tasks are pinned by hostname, as task pickup checks them.
func (s *Store) TasksReadyAt(ctx context.Context, scope, host string, sessions []string) (*time.Time, error) {
	var at *time.Time
	err := s.Pool.QueryRow(ctx, `SELECT MAX(updated_at) FROM coordination_tasks WHERE scope_key=$1 AND state='ready'
		AND ((assignee = ANY($3) AND (COALESCE(machine,'')='' OR lower(machine)=lower($2)))
			OR (assignee LIKE 'any:%' AND $2<>'' AND lower(machine)=lower($2)))`, scope, host, sessions).Scan(&at)
	return at, err
}
func (s *Store) ListTasks(ctx context.Context, scope, repo, state, assignee, machine string) ([]Task, error) {
	// Only tasks whose lease already ran out need the locked expiry check.
	rows, err := s.Pool.Query(ctx, `SELECT t.id FROM coordination_tasks t
		JOIN coordination_task_attempts a ON a.id=t.current_attempt_id AND a.task_id=t.id
		WHERE t.scope_key=$1 AND a.status='current' AND a.lease_expires_at <= now()`, scope)
	if err != nil {
		return nil, err
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		if err = s.expireTaskLease(ctx, scope, id); err != nil {
			return nil, err
		}
	}
	rows, err = s.Pool.Query(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND ($2='' OR repo=$2) AND ($3='' OR state=$3) AND ($4='' OR assignee=$4) AND ($5='' OR machine=$5) ORDER BY created_at,id`, scope, repo, state, assignee, machine)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Task{}
	// Drain the task rows before acquiring another connection. Looking up
	// attempts inside this loop can stall every reader on a saturated pool.
	byTask := make(map[string]int)
	var attemptIDs []string
	for rows.Next() {
		t, id, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		if id != "" {
			byTask[t.ID] = len(out)
			attemptIDs = append(attemptIDs, id)
		}
		out = append(out, *t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(attemptIDs) == 0 {
		return out, nil
	}

	attempts, err := s.Pool.Query(ctx, `SELECT a.task_id,a.id,a.machine,a.session,a.kind,a.created_at,a.heartbeat_at,a.lease_expires_at
		FROM coordination_task_attempts a JOIN coordination_tasks t ON t.id=a.task_id
		WHERE t.scope_key=$1 AND a.id=ANY($2::text[])`, scope, attemptIDs)
	if err != nil {
		return nil, err
	}
	defer attempts.Close()
	for attempts.Next() {
		var taskID string
		var a TaskAttempt
		if err := attempts.Scan(&taskID, &a.AttemptID, &a.Worker.Machine, &a.Worker.Session,
			&a.Worker.Kind, &a.ClaimedAt, &a.HeartbeatAt, &a.LeaseExpiresAt); err != nil {
			return nil, err
		}
		if i, ok := byTask[taskID]; ok && out[i].CurrentAttempt == a.AttemptID {
			out[i].Attempt = &a
		}
	}
	return out, attempts.Err()
}

func (s *Store) ClaimTask(ctx context.Context, scope, id, machine string, worker TaskWorkerIdentity, kind, key string) (*Task, error) {
	session := worker.Session
	if worker.Principal == "" {
		return nil, ErrTaskClaimConflict
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	var old TaskAttempt
	var oldKind, oldPrincipal string
	err = tx.QueryRow(ctx, `SELECT id,machine,session,kind,created_at,heartbeat_at,lease_expires_at,COALESCE(worker_principal,'') FROM coordination_task_attempts WHERE task_id=$1 AND idempotency_key=$2`, id, key).Scan(&old.AttemptID, &old.Worker.Machine, &old.Worker.Session, &oldKind, &old.ClaimedAt, &old.HeartbeatAt, &old.LeaseExpiresAt, &oldPrincipal)
	if err == nil {
		if oldPrincipal != worker.Principal || old.Worker.Machine != machine || old.Worker.Session != session || oldKind != kind {
			return nil, ErrTaskClaimConflict
		}
		// Read the replay under the task lock. After commit, recovery could
		// clear the attempt or replace it before a separate GetTask call.
		t, _, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks
			WHERE scope_key=$1 AND id=$2 AND current_attempt_id=$3 AND state<>'needs_attention'
			AND EXISTS (SELECT 1 FROM coordination_task_attempts WHERE id=$3 AND task_id=$2
				AND status='current' AND lease_expires_at>statement_timestamp()) FOR UPDATE`, scope, id, old.AttemptID))
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrTaskClaimConflict
		}
		if err != nil {
			return nil, err
		}
		old.Worker.Kind = oldKind
		t.Attempt = &old
		if err = tx.Commit(ctx); err != nil {
			return nil, err
		}
		return t, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	t, _, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if t.State != "ready" || (t.Machine != nil && *t.Machine != machine) {
		return nil, ErrTaskClaimConflict
	}
	if !taskAssigneeEligible(t.Assignee, session, kind, worker.UserID) {
		return nil, ErrTaskClaimConflict
	}
	var workerID string
	var kindRequirement *string
	if kind == "claude" || kind == "codex" {
		kindRequirement = &kind
	}
	err = tx.QueryRow(ctx, `SELECT worker_id FROM coordination_workers WHERE scope_key=$1 AND machine=$2 AND slots_free>0 AND lease_expires_at>NOW() AND ($3::text IS NULL OR EXISTS(SELECT 1 FROM jsonb_array_elements(tools) AS x(tool) WHERE tool->>'kind'=$3)) AND (COALESCE(cardinality($4::text[]),0)=0 OR repos @> to_jsonb($4::text[])) AND ($5::boolean IS NULL OR EXISTS(SELECT 1 FROM jsonb_array_elements(tools) AS x(tool) WHERE tool->'can_commit'=to_jsonb($5::boolean))) AND ($6::text IS NULL OR EXISTS(SELECT 1 FROM jsonb_array_elements(tools) AS x(tool) WHERE tool->>'kind'=$6)) ORDER BY worker_id LIMIT 1 FOR UPDATE`, scope, machine, t.Requires.Tool, t.Requires.Repos, t.Requires.CanCommit, kindRequirement).Scan(&workerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotCapable
	}
	if err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `UPDATE coordination_workers SET slots_free=slots_free-1 WHERE scope_key=$1 AND worker_id=$2`, scope, workerID); err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	attemptID := newTaskID("att_")
	expires := now.Add(TaskAttemptLease)
	_, err = tx.Exec(ctx, `INSERT INTO coordination_task_attempts(id,task_id,idempotency_key,machine,session,kind,worker_id,status,lease_expires_at,heartbeat_at,worker_principal) VALUES($1,$2,$3,$4,$5,$6,$7,'current',$8,$9,$10)`, attemptID, id, key, machine, session, kind, workerID, expires, now, worker.Principal)
	if err != nil {
		return nil, err
	}
	from, to := "ready", "claimed"
	if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state=$3,assignee=$4,current_attempt_id=$5,updated_at=$6 WHERE id=$1 AND scope_key=$2`, id, scope, to, session, attemptID, now); err != nil {
		return nil, err
	}
	a := TaskActor{Kind: "agent", Session: strPtr(session)}
	if err = s.appendTaskEvent(ctx, tx, id, scope, "claimed", &attemptID, a, &from, &to, ""); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.GetTask(ctx, scope, id)
}
func taskAssigneeEligible(assignee, session, kind, userID string) bool {
	if assignee == "" {
		return false
	}
	if strings.HasPrefix(assignee, "person:") {
		return strings.TrimPrefix(assignee, "person:") == userID && userID != ""
	}
	if !strings.HasPrefix(assignee, "any:") {
		return assignee == session
	}
	return kind == strings.TrimPrefix(assignee, "any:")
}

// TaskAssignmentConditions are checked against the same locked task as the write.
type TaskAssignmentConditions struct {
	ExpectedAssignee *string
	ExpectedRevision *int64
	RequireReady     bool
}

// UpdateTaskAssignment changes the owner of a task before a worker starts it.
// The assignment event is written in the same transaction as the update.
func (s *Store) UpdateTaskAssignment(ctx context.Context, scope, id string, assignee *string, cond TaskAssignmentConditions, machineSet bool, machine *string, actor TaskActor) (*Task, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	t, _, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if t.State != "queued" && t.State != "ready" {
		return nil, ErrTaskTransition
	}
	// Dependencies can put the task back in the queue without changing its
	// assignment revision. Only automatic pickup needs it to be ready.
	if (cond.RequireReady && t.State != "ready") ||
		(cond.ExpectedAssignee != nil && t.Assignee != *cond.ExpectedAssignee) ||
		(cond.ExpectedRevision != nil && t.AssignmentRevision != *cond.ExpectedRevision) {
		return nil, ErrTaskClaimConflict
	}
	newAssignee := t.Assignee
	if assignee != nil {
		newAssignee = *assignee
	}
	newMachine := t.Machine
	if machineSet {
		newMachine = machine
	}
	// Return our own version, even if another writer takes the row as soon
	// as we commit. A retry must never refer to a later pickup by this owner.
	updated, attemptID, err := scanTask(tx.QueryRow(ctx, `UPDATE coordination_tasks
        SET assignee=$3,machine=$4,updated_at=clock_timestamp()
        WHERE scope_key=$1 AND id=$2 RETURNING `+taskColumns, scope, id, newAssignee, newMachine))
	if err != nil {
		return nil, err
	}
	if err = loadTaskAttempt(ctx, tx, updated, attemptID); err != nil {
		return nil, err
	}
	note := ""
	if deref(t.Machine) != deref(newMachine) {
		note = "machine: " + deref(t.Machine) + " -> " + deref(newMachine)
	}
	if err = s.appendTaskEvent(ctx, tx, t.ID, scope, "assigned", nil, actor, nullable(t.Assignee), nullable(newAssignee), note); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return updated, nil
}

func (s *Store) ValidateTaskAttempt(ctx context.Context, scope, id, attemptID string) error {
	var ok bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_tasks t JOIN coordination_task_attempts a ON a.id=t.current_attempt_id WHERE t.scope_key=$1 AND t.id=$2 AND a.id=$3 AND t.state<>'needs_attention' AND a.status='current' AND a.lease_expires_at>NOW())`, scope, id, attemptID).Scan(&ok)
	if err != nil {
		return err
	}
	if !ok {
		return ErrTaskFenced
	}
	return nil
}

// The caller holds the task row lock. A completed execution lease is not
// needed for review or landing, only for writes during execution.
func checkExecutingWorker(ctx context.Context, tx pgx.Tx, id, attemptID string, worker TaskWorkerIdentity) error {
	var active bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_task_attempts
		WHERE id=$1 AND task_id=$2 AND session=$3 AND worker_principal=$4
		AND status='current' AND lease_expires_at>statement_timestamp())`, attemptID, id, worker.Session, worker.Principal).Scan(&active)
	if err != nil {
		return err
	}
	if !active {
		return ErrTaskFenced
	}
	return nil
}

func (s *Store) RecordVerificationFailure(ctx context.Context, scope, id, attemptID string, worker TaskWorkerIdentity, reason, note string, result *TaskResult) (*Task, error) {
	if result == nil || result.Verification == nil || result.Verification.Tests.Status == "passed" || !validTaskVerifier(result.Verification.VerifiedBy) {
		return nil, ErrTaskTransition
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	t, current, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if current != attemptID || t.State != "running" {
		return nil, ErrTaskFenced
	}
	if err = checkExecutingWorker(ctx, tx, id, attemptID, worker); err != nil {
		return nil, err
	}
	var failures int
	if err = tx.QueryRow(ctx, `SELECT count(*) FROM coordination_task_events WHERE task_id=$1 AND event_type='verification_failed'`, id).Scan(&failures); err != nil {
		return nil, err
	}
	newState := t.State
	if failures+1 >= t.RetryPolicy.MaxAttempts {
		newState = "needs_attention"
		// Stop the lease with the task. The attempt and its work stay
		// available to a human deciding whether to resume or retry.
		if _, err = tx.Exec(ctx, `UPDATE coordination_task_attempts SET status='expired',
			lease_expires_at=LEAST(lease_expires_at,clock_timestamp()) WHERE id=$1 AND task_id=$2`, current, id); err != nil {
			return nil, err
		}
	}
	raw, _ := json.Marshal(result)
	if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET result=$3,state=$4,updated_at=NOW() WHERE id=$1 AND scope_key=$2`, id, scope, raw, newState); err != nil {
		return nil, err
	}
	from := t.State
	if err = s.appendTaskEvent(ctx, tx, id, scope, "verification_failed", &attemptID, TaskActor{Kind: "agent", Session: strPtr(worker.Session)}, &from, &newState, strings.TrimSpace(reason+" "+note+" "+result.Verification.Tests.Summary)); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.GetTask(ctx, scope, id)
}

func validTaskVerifier(v string) bool {
	return strings.HasPrefix(v, "memrod@") || strings.HasPrefix(v, "workspace-host@")
}

func verifiedTaskResult(t *Task, result *TaskResult) bool {
	if result == nil || result.Commit == "" || result.Verification == nil {
		return false
	}
	v := result.Verification
	return v.Commit == result.Commit && v.Base != "" && v.IsDescendant && len(v.DiffFiles) > 0 &&
		v.Tests.Status == "passed" && v.Tests.ExitCode != nil && *v.Tests.ExitCode == 0 &&
		validTaskVerifier(v.VerifiedBy) && (t.TestCommand == nil || v.Tests.Command == *t.TestCommand)
}

// Check the approved snapshot under the task lock at issuance, redemption,
// and landing outcome. Redemption authenticates with the scoped token.
func checkTaskApproval(ctx context.Context, tx pgx.Tx, t *Task, worker *TaskWorkerIdentity) error {
	if (t.State != "approved" && t.State != "landing") || !verifiedTaskResult(t, t.Result) {
		return ErrTaskExportForbidden
	}
	var owner TaskWorkerIdentity
	err := tx.QueryRow(ctx, `SELECT session,worker_principal FROM coordination_task_attempts
		WHERE id=$1 AND task_id=$2 AND status='completed' AND approved_commit=$3
		AND worker_principal IS NOT NULL`, t.CurrentAttempt, t.ID, t.Result.Verification.Commit).Scan(&owner.Session, &owner.Principal)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && worker != nil && (worker.Session != owner.Session || worker.Principal != owner.Principal)) {
		return ErrTaskExportForbidden
	}
	return err
}

// BeginTaskLanding atomically checks approval and the current worker attempt,
// moves the task to landing, and stores only a hash of its one-use export token.
func (s *Store) BeginTaskLanding(ctx context.Context, scope, id, attemptID string, worker TaskWorkerIdentity, token string) (time.Time, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return time.Time{}, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return time.Time{}, err
	}
	t, current, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, ErrTaskNotFound
	}
	if err != nil {
		return time.Time{}, err
	}
	if current != attemptID {
		return time.Time{}, ErrTaskStaleAttempt
	}
	if err = checkTaskApproval(ctx, tx, t, &worker); err != nil {
		return time.Time{}, err
	}
	from := t.State
	if t.State == "approved" {
		if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state='landing',updated_at=NOW() WHERE id=$1 AND scope_key=$2`, id, scope); err != nil {
			return time.Time{}, err
		}
		if err = s.appendTaskEvent(ctx, tx, id, scope, "land_started", &attemptID, TaskActor{Kind: "agent", Session: strPtr(worker.Session)}, &from, strPtr("landing"), "hosted task export requested"); err != nil {
			return time.Time{}, err
		}
	}
	hash := sha256.Sum256([]byte(token))
	hashText := hex.EncodeToString(hash[:])
	expires := time.Now().UTC().Add(10 * time.Minute)
	if _, err = tx.Exec(ctx, `INSERT INTO coordination_task_export_tokens(token_hash,task_id,attempt_id,expires_at) VALUES($1,$2,$3,$4)`, hashText, id, attemptID, expires); err != nil {
		return time.Time{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return time.Time{}, err
	}
	return expires, nil
}

func (s *Store) ConsumeTaskExportToken(ctx context.Context, id, attemptID, token string) (string, TaskBundleRange, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return "", TaskBundleRange{}, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task-export:'||$1,0))`, id); err != nil {
		return "", TaskBundleRange{}, err
	}
	t, current, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE id=$1 FOR UPDATE`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return "", TaskBundleRange{}, ErrTaskNotFound
	}
	if err != nil {
		return "", TaskBundleRange{}, err
	}
	provided := sha256.Sum256([]byte(token))
	providedText := hex.EncodeToString(provided[:])
	rows, err := tx.Query(ctx, `SELECT token_hash,attempt_id,expires_at,used_at FROM coordination_task_export_tokens WHERE task_id=$1`, id)
	if err != nil {
		return "", TaskBundleRange{}, err
	}
	matchedAttempt := ""
	matched := false
	usable := false
	for rows.Next() {
		var stored, storedAttempt string
		var expires time.Time
		var used *time.Time
		if err = rows.Scan(&stored, &storedAttempt, &expires, &used); err != nil {
			rows.Close()
			return "", TaskBundleRange{}, err
		}
		same := subtle.ConstantTimeCompare([]byte(stored), []byte(providedText))
		if same == 1 {
			matched = true
			matchedAttempt = storedAttempt
			usable = used == nil && time.Now().UTC().Before(expires)
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return "", TaskBundleRange{}, err
	}
	if !matched || !usable {
		return "", TaskBundleRange{}, ErrTaskExportToken
	}
	if current != attemptID || matchedAttempt != attemptID {
		return "", TaskBundleRange{}, ErrTaskStaleAttempt
	}
	if err = checkTaskApproval(ctx, tx, t, nil); err != nil {
		return "", TaskBundleRange{}, err
	}
	tag, err := tx.Exec(ctx, `UPDATE coordination_task_export_tokens SET used_at=NOW() WHERE token_hash=$1 AND task_id=$2 AND attempt_id=$3 AND used_at IS NULL AND expires_at>NOW()`, providedText, id, attemptID)
	if err != nil {
		return "", TaskBundleRange{}, err
	}
	if tag.RowsAffected() != 1 {
		return "", TaskBundleRange{}, ErrTaskExportToken
	}
	value := TaskBundleRange{Base: t.Result.Verification.Base, Commit: t.Result.Verification.Commit}
	if err = tx.Commit(ctx); err != nil {
		return "", TaskBundleRange{}, err
	}
	return t.ScopeKey, value, nil
}

func (s *Store) HeartbeatTaskAttempt(ctx context.Context, scope, id, attemptID string, worker TaskWorkerIdentity) (*Task, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	t, _, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if t.CurrentAttemptID() != attemptID || t.State == "needs_attention" {
		return nil, ErrTaskFenced
	}
	// NOW() is the transaction start and can predate the task lock wait.
	tag, err := tx.Exec(ctx, `UPDATE coordination_task_attempts SET heartbeat_at=statement_timestamp(),
		lease_expires_at=statement_timestamp()+$4::interval
		WHERE id=$1 AND task_id=$2 AND session=$3 AND worker_principal=$5
		AND status='current' AND lease_expires_at>statement_timestamp()`, attemptID, id, worker.Session, TaskAttemptLease, worker.Principal)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() != 1 {
		return nil, ErrTaskFenced
	}
	a := TaskActor{Kind: "agent", Session: strPtr(worker.Session)}
	if err = s.appendTaskEvent(ctx, tx, id, scope, "state_changed", &attemptID, a, nil, nil, "heartbeat"); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.GetTask(ctx, scope, id)
}
func (t *Task) CurrentAttemptID() string { return t.CurrentAttempt }

func (s *Store) TransitionTask(ctx context.Context, scope, id string, worker TaskWorkerIdentity, to, note string, result *TaskResult, attemptID string, actor TaskActor, notices ...TaskNotice) (*Task, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if to == "completed" || to == "failed" {
		if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task-scope:'||$1,0))`, scope); err != nil {
			return nil, err
		}
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	t, current, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	reviewing := to == "approved" || to == "changes_requested"
	if reviewing {
		if attemptID == "" || current != attemptID {
			return nil, ErrTaskStaleAttempt
		}
		// The agent that created a review "agent" task may send it back with
		// changes (#492); approving, which lets the work land, stays a person's.
		agentChanges := to == "changes_requested" && t.Review == "agent" && actor.Kind == "agent" && deref(actor.Session) != "" &&
			deref(actor.Session) == deref(t.CreatedBy.Session) && deref(actor.UserID) == deref(t.CreatedBy.UserID) && deref(actor.UserID) != ""
		if agentChanges {
			if err = loadTaskAttempt(ctx, tx, t, current); err != nil {
				return nil, err
			}
			agentChanges = t.Attempt == nil || t.Attempt.Worker.Session != deref(actor.Session)
		}
		if !agentChanges && (actor.Kind != "human" || deref(actor.UserID) == "" || (t.Reviewer != nil && *t.Reviewer != *actor.UserID)) {
			return nil, ErrTaskTransition
		}
		result = t.Result
	} else if attemptID == "" || current != attemptID {
		return nil, ErrTaskFenced
	} else if t.State == "landing" {
		if err = checkTaskApproval(ctx, tx, t, &worker); errors.Is(err, ErrTaskExportForbidden) {
			return nil, ErrTaskFenced
		} else if err != nil {
			return nil, err
		}
		// A merge may produce a different main commit. Keep the exact
		// verification that was approved, regardless of the request body.
		if to == "completed" {
			if result == nil || result.Commit == "" {
				return nil, fmt.Errorf("%w: completed requires main_commit", ErrTaskTransition)
			}
			t.Result.Commit = result.Commit
		}
		result = t.Result
	} else if err = checkExecutingWorker(ctx, tx, id, attemptID, worker); err != nil {
		return nil, err
	}
	// These edges belong to human recovery and answer, even on older
	// tasks that entered needs_attention with a still-current lease.
	if t.State == "needs_attention" || (t.State == "waiting_for_input" && t.pendingQuestion()) {
		return nil, ErrTaskTransition
	}
	if !legalTaskTransition(t.State, to) {
		return nil, fmt.Errorf("%w: %s -> %s", ErrTaskTransition, t.State, to)
	}
	if (to == "review_required" || to == "approved") && !verifiedTaskResult(t, result) {
		return nil, fmt.Errorf("%w: dispatcher verification is required before review", ErrTaskTransition)
	}
	if result == nil {
		result = t.Result
	} else if t.Result != nil && t.Result.Verification != nil && (result.Verification == nil ||
		(!t.Result.Verification.SelfReported && t.Result.Verification.Commit == result.Commit)) {
		// A trusted verification (#361) of this commit stays; a worker's own
		// report can't replace it. A new commit needs a new verification.
		result.Verification = t.Result.Verification
	}
	raw, _ := json.Marshal(result)
	from := t.State
	if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state=$3,result=$4,updated_at=NOW() WHERE id=$1 AND scope_key=$2`, id, scope, to, raw); err != nil {
		return nil, err
	}
	eventType := "state_changed"
	if reviewing {
		eventType = "review_decision"
	}
	if to == "failed" && t.State == "landing" {
		eventType = "land_failed"
	}
	if to == "review_required" {
		eventType = "completed"
	}
	if to == "landing" {
		eventType = "land_started"
	}
	if to == "completed" {
		eventType = "completed"
	}
	if err = s.appendTaskEvent(ctx, tx, id, scope, eventType, nullable(attemptID), actor, &from, &to, note); err != nil {
		return nil, err
	}
	if to == "review_required" {
		if err = s.appendTaskEvent(ctx, tx, id, scope, "tests_passed", nullable(attemptID), TaskActor{Kind: "system"}, nil, nil, result.Verification.Tests.Summary); err != nil {
			return nil, err
		}
	}
	if to == "completed" {
		verifiedTests := result.Tests
		if result.Verification != nil {
			verifiedTests = result.Verification.Tests
		}
		if verifiedTests.Status == "passed" {
			if err = s.appendTaskEvent(ctx, tx, id, scope, "tests_passed", nullable(attemptID), TaskActor{Kind: "system"}, nil, nil, verifiedTests.Summary); err != nil {
				return nil, err
			}
		}
		if verifiedTests.Status == "failed" {
			if err = s.appendTaskEvent(ctx, tx, id, scope, "tests_failed", nullable(attemptID), TaskActor{Kind: "system"}, nil, nil, verifiedTests.Summary); err != nil {
				return nil, err
			}
		}
		if err = s.appendTaskEvent(ctx, tx, id, scope, "main_updated", nullable(attemptID), actor, nil, nil, result.Commit); err != nil {
			return nil, err
		}
		if _, err = tx.Exec(ctx, `WITH ready AS (
			UPDATE coordination_tasks SET state='ready',base=$2,updated_at=NOW()
			WHERE scope_key=$1 AND state='queued' AND after_tasks @> to_jsonb(ARRAY[$3]::text[])
			AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(after_tasks) AS deps(dep)
				LEFT JOIN coordination_tasks p ON p.id=deps.dep AND p.scope_key=coordination_tasks.scope_key
				WHERE deps.dep LIKE 'pr:%' OR p.id IS NULL OR p.state<>'completed')
			RETURNING id,scope_key)
			INSERT INTO coordination_task_events(id,task_id,scope_key,who,event_type,actor,from_state,to_state,note)
			SELECT 'evt_'||replace(gen_random_uuid()::text,'-',''),id,scope_key,'system','state_changed','{"kind":"system"}'::jsonb,'queued','ready','dependencies completed; base set from final dependency' FROM ready`, scope, result.Commit, id); err != nil {
			return nil, err
		}
	}
	autoApprove := to == "review_required" && t.Review == "none" && !result.Verification.SelfReported
	if to == "approved" || autoApprove {
		approver := deref(actor.UserID)
		if autoApprove {
			approver = "system"
			if err = s.appendTaskEvent(ctx, tx, id, scope, "review_decision", &attemptID, TaskActor{Kind: "system"}, &to, strPtr("approved"), "review=none; approved automatically"); err != nil {
				return nil, err
			}
		}
		tag, err := tx.Exec(ctx, `UPDATE coordination_task_attempts SET approved_commit=$3
			WHERE id=$1 AND task_id=$2 AND status IN ('current','completed')`, current, id, result.Verification.Commit)
		if err != nil {
			return nil, err
		}
		if tag.RowsAffected() != 1 {
			return nil, ErrTaskStaleAttempt
		}
		if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state='approved',approved_by=$2,updated_at=NOW() WHERE id=$1`, id, approver); err != nil {
			return nil, err
		}
	}
	if to == "review_required" || to == "approved" || to == "failed" {
		if current != "" {
			if _, err = tx.Exec(ctx, `UPDATE coordination_task_attempts SET status='completed' WHERE id=$1 AND status='current'`, current); err != nil {
				return nil, err
			}
		}
	}
	if to == "changes_requested" && current != "" {
		now := time.Now().UTC()
		if _, err = tx.Exec(ctx, `UPDATE coordination_task_attempts SET status='current',heartbeat_at=$2,lease_expires_at=$3 WHERE id=$1`, current, now, now.Add(TaskAttemptLease)); err != nil {
			return nil, err
		}
	}
	if to == "failed" {
		if err = s.blockDependentsTx(ctx, tx, scope, id, "dependency failed"); err != nil {
			return nil, err
		}
	}
	return commitTaskWithNotices(ctx, tx, scope, id, from, notices)
}

func (s *Store) AskTaskQuestion(ctx context.Context, scope, id, attemptID, text, kind string, worker TaskWorkerIdentity, notices ...TaskNotice) (*Task, error) {
	if kind != "question" && kind != "approval" {
		return nil, ErrTaskTransition
	}
	q := TaskQuestion{Text: text, Kind: kind, AskedAt: time.Now().UTC(), AskedBy: TaskQuestionActor{Kind: "agent", Session: strPtr(worker.Session), AttemptID: strPtr(attemptID)}, Answer: nil}
	raw, _ := json.Marshal(q)
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	t, current, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if current != attemptID {
		return nil, ErrTaskFenced
	}
	if t.State != "running" {
		return nil, ErrTaskTransition
	}
	if err = checkExecutingWorker(ctx, tx, id, attemptID, worker); err != nil {
		return nil, err
	}
	from, to := t.State, "waiting_for_input"
	if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state=$3,question=$4,updated_at=NOW() WHERE id=$1 AND scope_key=$2`, id, scope, to, raw); err != nil {
		return nil, err
	}
	a := TaskActor{Kind: "agent", Session: strPtr(worker.Session)}
	if err = s.appendTaskEvent(ctx, tx, id, scope, "question_asked", &attemptID, a, &from, &to, text); err != nil {
		return nil, err
	}
	return commitTaskWithNotices(ctx, tx, scope, id, from, notices)
}

func (t *Task) pendingQuestion() bool {
	return t.Question != nil && t.Question.Answer == nil && deref(t.Question.AskedBy.AttemptID) == t.CurrentAttempt
}

func (s *Store) AnswerTaskQuestion(ctx context.Context, scope, id, attemptID, answer string, actor TaskActor) (*Task, error) {
	if actor.Kind != "human" || deref(actor.UserID) == "" {
		return nil, ErrTaskTransition
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	t, current, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if attemptID == "" || current != attemptID {
		return nil, ErrTaskStaleAttempt
	}
	if t.State != "waiting_for_input" || t.Question == nil {
		return nil, ErrTaskTransition
	}
	if deref(t.Question.AskedBy.AttemptID) != attemptID {
		return nil, ErrTaskStaleAttempt
	}
	t.Question.Answer = strPtr(answer)
	now := time.Now().UTC()
	t.Question.AnsweredAt = &now
	t.Question.AnsweredBy = &actor
	raw, _ := json.Marshal(t.Question)
	from, to := t.State, "running"
	// A human may answer only while the asking attempt is live. An
	// expired worker must first be explicitly resumed, even before a GET.
	tag, err := tx.Exec(ctx, `UPDATE coordination_tasks SET state=$3,question=$4,updated_at=NOW()
		WHERE id=$1 AND scope_key=$2 AND EXISTS (SELECT 1 FROM coordination_task_attempts
			WHERE id=$5 AND task_id=$1 AND status='current' AND lease_expires_at>statement_timestamp())`, id, scope, to, raw, current)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() != 1 {
		return nil, ErrTaskStaleAttempt
	}
	if err = s.appendTaskEvent(ctx, tx, id, scope, "answered", nullable(current), actor, &from, &to, answer); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.GetTask(ctx, scope, id)
}

// LinkTaskPR records the pull request that carries a task's work, so the task
// can finish when the PR merges or closes (#324).
func (s *Store) LinkTaskPR(ctx context.Context, scope, id, prURL string, actor TaskActor) (*Task, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `UPDATE coordination_tasks SET result=jsonb_set(CASE WHEN jsonb_typeof(result)='object' THEN result ELSE '{}'::jsonb END,'{pr_url}',to_jsonb($3::text)),updated_at=NOW()
		WHERE scope_key=$1 AND id=$2`, scope, id, prURL)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, ErrTaskNotFound
	}
	if err = s.appendTaskEvent(ctx, tx, id, scope, "pr_linked", nil, actor, nil, nil, prURL); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.GetTask(ctx, scope, id)
}

// RecordTrustedVerification stores a verification submitted with a task
// verifier key (#361) on the task's current attempt. Unlike a worker's own
// report it is not self-reported, so a review:none task can auto-approve.
func (s *Store) RecordTrustedVerification(ctx context.Context, scope, id, attemptID string, v TaskVerification, actor TaskActor) (*Task, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	t, current, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if attemptID == "" || current != attemptID {
		return nil, ErrTaskStaleAttempt
	}
	if t.State != "running" && t.State != "changes_requested" {
		return nil, fmt.Errorf("%w: a task in %s can't be verified", ErrTaskTransition, t.State)
	}
	if !validTaskVerifier(v.VerifiedBy) {
		return nil, fmt.Errorf("%w: unknown verifier", ErrTaskTransition)
	}
	v.SelfReported = false
	result := t.Result
	if result == nil {
		result = &TaskResult{}
	}
	result.Verification = &v
	raw, _ := json.Marshal(result)
	if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET result=$3,updated_at=NOW() WHERE id=$1 AND scope_key=$2`, id, scope, raw); err != nil {
		return nil, err
	}
	if err = s.appendTaskEvent(ctx, tx, id, scope, "verified", &attemptID, actor, nil, nil, v.Tests.Summary); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return s.GetTask(ctx, scope, id)
}

// FinishTask completes or cancels a task worked outside the dispatcher, such
// as an interactive agent's task whose PR merged or closed (#324). A task with
// a dispatcher attempt in flight keeps the attempt lifecycle, so this only
// moves tasks no worker holds. Finishing again in the same state is a no-op.
func (s *Store) FinishTask(ctx context.Context, scope, id, to, prURL, commit, note string, actor TaskActor, notices ...TaskNotice) (*Task, error) {
	if to != "completed" && to != "cancelled" {
		return nil, fmt.Errorf("%w: finish to %s", ErrTaskTransition, to)
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task-scope:'||$1,0))`, scope); err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	t, _, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if t.State == to {
		return t, nil
	}
	switch t.State {
	case "queued", "ready", "blocked", "needs_attention":
	default:
		return nil, fmt.Errorf("%w: a task in %s is finished by its worker or recovered by a person", ErrTaskTransition, t.State)
	}
	result := t.Result
	if result == nil {
		result = &TaskResult{}
	}
	if prURL != "" {
		result.PRURL = &prURL
	}
	if commit != "" {
		result.Commit = commit
	}
	raw, _ := json.Marshal(result)
	from := t.State
	if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state=$3,result=$4,updated_at=NOW() WHERE id=$1 AND scope_key=$2`, id, scope, to, raw); err != nil {
		return nil, err
	}
	eventType := "cancelled"
	if to == "completed" {
		eventType = "landed"
	}
	if note == "" && prURL != "" {
		note = prURL
		if commit != "" {
			note += " @ " + commit
		}
	}
	if err = s.appendTaskEvent(ctx, tx, id, scope, eventType, nil, actor, &from, &to, note); err != nil {
		return nil, err
	}
	if to == "completed" {
		// Dependents waiting on this task become ready, based on the merge commit when known.
		if _, err = tx.Exec(ctx, `WITH ready AS (
			UPDATE coordination_tasks SET state='ready',base=COALESCE(NULLIF($2,''),base),updated_at=NOW()
			WHERE scope_key=$1 AND state='queued' AND after_tasks @> to_jsonb(ARRAY[$3]::text[])
			AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(after_tasks) AS deps(dep)
				LEFT JOIN coordination_tasks p ON p.id=deps.dep AND p.scope_key=coordination_tasks.scope_key
				WHERE deps.dep LIKE 'pr:%' OR p.id IS NULL OR p.state<>'completed')
			RETURNING id,scope_key)
			INSERT INTO coordination_task_events(id,task_id,scope_key,who,event_type,actor,from_state,to_state,note)
			SELECT 'evt_'||replace(gen_random_uuid()::text,'-',''),id,scope_key,'system','state_changed','{"kind":"system"}'::jsonb,'queued','ready','dependencies completed' FROM ready`, scope, commit, id); err != nil {
			return nil, err
		}
	} else if err = s.blockDependentsTx(ctx, tx, scope, id, "dependency cancelled"); err != nil {
		return nil, err
	}
	return commitTaskWithNotices(ctx, tx, scope, id, from, notices)
}

func (s *Store) RecoverTask(ctx context.Context, scope, id, action, attemptID, note string, actor TaskActor) (*Task, error) {
	if actor.Kind != "human" || deref(actor.UserID) == "" {
		return nil, ErrTaskTransition
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if action == "cancel" {
		if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task-scope:'||$1,0))`, scope); err != nil {
			return nil, err
		}
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return nil, err
	}
	// A recovery can be the first request after a process restart. Check
	// the persisted lease here rather than depending on a prior GET.
	lost, err := s.expireTaskLeaseTx(ctx, tx, scope, id)
	if err != nil {
		return nil, err
	}
	t, current, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2 FOR UPDATE`, scope, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrTaskNotFound
	}
	if err != nil {
		return nil, err
	}
	if current != attemptID {
		return nil, ErrTaskStaleAttempt
	}
	// Recovery time runs from the heartbeat gap that lost this attempt, if any.
	var lostAt *time.Time
	if err = tx.QueryRow(ctx, `SELECT max(occurred_at) FROM coordination_task_events
		WHERE task_id=$1 AND attempt_id=$2 AND event_type='heartbeat_gap'`, id, current).Scan(&lostAt); err != nil {
		return nil, err
	}
	old := t.State
	switch action {
	case "retry":
		if old != "needs_attention" {
			return nil, ErrTaskTransition
		}
		var count int
		if err = tx.QueryRow(ctx, `SELECT count(*) FROM coordination_task_attempts WHERE task_id=$1`, id).Scan(&count); err != nil {
			return nil, err
		}
		if count >= t.RetryPolicy.MaxAttempts {
			return nil, ErrTaskRetryLimit
		}
		if current != "" {
			var kind string
			if err = tx.QueryRow(ctx, `SELECT kind FROM coordination_task_attempts WHERE id=$1`, current).Scan(&kind); err != nil {
				return nil, err
			}
			if _, err = tx.Exec(ctx, `UPDATE coordination_task_attempts SET status='superseded' WHERE id=$1`, current); err != nil {
				return nil, err
			}
			assignee := "any:" + kind
			if t.Requires.Tool != nil {
				assignee = "any:" + *t.Requires.Tool
			} else if kind == "hosted_workspace" || kind == "agent" {
				assignee = "any:codex"
			}
			_, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state='ready',assignee=$2,current_attempt_id=NULL,question=NULL,updated_at=NOW() WHERE id=$1`, id, assignee)
		} else {
			_, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state='ready',current_attempt_id=NULL,updated_at=NOW() WHERE id=$1`, id)
		}
	case "resume":
		if old != "needs_attention" || current == "" {
			return nil, ErrTaskTransition
		}
		tag, resumeErr := tx.Exec(ctx, `UPDATE coordination_task_attempts SET status='current',heartbeat_at=statement_timestamp(),
			lease_expires_at=statement_timestamp()+$3::interval,approved_commit=NULL
			WHERE id=$1 AND task_id=$2 AND worker_principal IS NOT NULL`, current, id, TaskAttemptLease)
		if resumeErr != nil {
			return nil, resumeErr
		}
		if tag.RowsAffected() != 1 {
			return nil, fmt.Errorf("%w: cannot resume an unidentified worker, retry or cancel", ErrTaskTransition)
		}
		next := "running"
		if t.pendingQuestion() {
			next = "waiting_for_input"
		}
		_, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state=$2,approved_by=NULL,updated_at=NOW() WHERE id=$1`, id, next)
	case "cancel":
		if old != "needs_attention" && old != "blocked" && old != "failed" && old != "ready" && old != "queued" {
			return nil, ErrTaskTransition
		}
		if current != "" {
			if _, err = tx.Exec(ctx, `UPDATE coordination_task_attempts SET status='cancelled' WHERE id=$1`, current); err != nil {
				return nil, err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state='cancelled',updated_at=NOW() WHERE id=$1`, id)
		if err == nil {
			err = s.blockDependentsTx(ctx, tx, scope, id, "dependency cancelled")
		}
	default:
		return nil, ErrTaskTransition
	}
	if err != nil {
		return nil, err
	}
	// Snapshot the result while holding the lock. A replacement worker
	// may claim immediately after commit, before the HTTP response.
	updated, attempt, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM coordination_tasks WHERE scope_key=$1 AND id=$2`, scope, id))
	if err != nil {
		return nil, err
	}
	if err = loadTaskAttempt(ctx, tx, updated, attempt); err != nil {
		return nil, err
	}
	if err = s.appendTaskEvent(ctx, tx, id, scope, "recovered", nullable(current), actor, &old, &updated.State, note); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	if lost {
		metrics.CoordinationTasksLost.Inc()
	}
	if lostAt != nil {
		metrics.CoordinationTaskRecovery.Observe(time.Since(*lostAt).Seconds())
	}
	return updated, nil
}

func (s *Store) expireTaskLease(ctx context.Context, scope, id string) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('task:'||$1||':'||$2,0))`, scope, id); err != nil {
		return err
	}
	lost, err := s.expireTaskLeaseTx(ctx, tx, scope, id)
	if err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	if lost {
		metrics.CoordinationTasksLost.Inc()
	}
	return nil
}

// The caller holds the task advisory lock. Use the database clock after
// acquiring it, since the transaction may have waited behind a heartbeat.
// It reports whether it expired an attempt, for the caller to count once committed.
func (s *Store) expireTaskLeaseTx(ctx context.Context, tx pgx.Tx, scope, id string) (bool, error) {
	var state, attemptID string
	var expires time.Time
	err := tx.QueryRow(ctx, `SELECT t.state,a.id,a.lease_expires_at FROM coordination_tasks t
		JOIN coordination_task_attempts a ON a.id=t.current_attempt_id AND a.task_id=t.id
		WHERE t.scope_key=$1 AND t.id=$2 AND a.status='current'
		AND a.lease_expires_at<=statement_timestamp() FOR UPDATE OF t,a`, scope, id).Scan(&state, &attemptID, &expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	from, to := state, "needs_attention"
	if !legalTaskTransition(from, to) {
		return false, nil
	}
	if _, err = tx.Exec(ctx, `UPDATE coordination_task_attempts SET status='expired' WHERE id=$1`, attemptID); err != nil {
		return false, err
	}
	if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state=$2,updated_at=NOW() WHERE id=$1`, id, to); err != nil {
		return false, err
	}
	return true, s.appendTaskEvent(ctx, tx, id, scope, "heartbeat_gap", &attemptID, TaskActor{Kind: "system"}, &from, &to, "lease expired at "+expires.UTC().Format(time.RFC3339)+"; worker may still be running")
}

func (s *Store) blockDependentsTx(ctx context.Context, tx pgx.Tx, scope, id, reason string) error {
	rows, err := tx.Query(ctx, `WITH RECURSIVE blocked(id) AS (SELECT t.id FROM coordination_tasks t WHERE t.scope_key=$1 AND t.state='queued' AND t.after_tasks @> to_jsonb(ARRAY[$2]::text[]) UNION SELECT d.id FROM coordination_tasks d JOIN blocked b ON d.after_tasks @> to_jsonb(ARRAY[b.id]::text[]) WHERE d.scope_key=$1 AND d.state='queued') SELECT id FROM blocked`, scope, id)
	if err != nil {
		return err
	}
	ids := []string{}
	for rows.Next() {
		var v string
		if err = rows.Scan(&v); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, v)
	}
	rows.Close()
	for _, dep := range ids {
		from, to := "queued", "blocked"
		if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET state=$2,blocked_reason=$3,updated_at=NOW() WHERE id=$1`, dep, to, reason); err != nil {
			return err
		}
		if err = s.appendTaskEvent(ctx, tx, dep, scope, "state_changed", nil, TaskActor{Kind: "system"}, &from, &to, reason); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) TaskEvents(ctx context.Context, scope, id string) ([]TaskEvent, error) {
	if _, err := s.GetTask(ctx, scope, id); err != nil {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, `SELECT id,task_id,attempt_id,event_type,from_state,to_state,actor,note,occurred_at FROM coordination_task_events WHERE scope_key=$1 AND task_id=$2
		UNION ALL SELECT 'evt_hook_'||e.id::text,e.task_id,e.attempt_id,CASE e.outcome WHEN 'warn' THEN 'conflict_warning' ELSE 'plan_registered' END,NULL,NULL,jsonb_build_object('kind','agent','session',e.session,'user_id',NULL,'name',NULL),e.detail,e.created_at FROM coordination_events e WHERE e.scope_key=$1 AND e.task_id=$2
		ORDER BY 9,id`, scope, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TaskEvent{}
	for rows.Next() {
		var ev TaskEvent
		var raw []byte
		if err = rows.Scan(&ev.ID, &ev.TaskID, &ev.AttemptID, &ev.Type, &ev.From, &ev.To, &raw, &ev.Note, &ev.At); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(raw, &ev.Actor); err != nil {
			return nil, err
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}

// VerifiesTestSummary binds evidence to the verifier's actual words on the
// current result. A worker's own report cannot confer trust on a memory.
func (t *Task) VerifiesTestSummary(content string) bool {
	return t != nil && (t.State == "approved" || t.State == "landing" || t.State == "landed" || t.State == "review_required") &&
		verifiedTaskResult(t, t.Result) && !t.Result.Verification.SelfReported && strings.TrimSpace(content) != "" && content == t.Result.Verification.Tests.Summary
}
