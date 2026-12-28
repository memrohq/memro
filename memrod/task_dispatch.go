// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

// Task coordination is an outer loop around the existing memrod run. The
// run still owns provider protocols and Phase 1 admission; this loop owns the
// server task state, its exact base commit, and landing.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Each worker lists every state route 20 times/minute at this cadence, below
// the default 200 requests/minute allowance per route and coordination session.
var dispatchEvery = 3 * time.Second

// Worker and attempt leases refresh every 20 seconds, or 3 heartbeats/minute.
var taskHeartbeatEvery = 20 * time.Second
var errTaskAssignment = errors.New("task assignment lost to another dispatcher")
var errTaskVerification = errors.New("task verification failed")
var errTaskClaimMissingAttempt = errors.New("task claim response did not contain attempt_id")
var errTaskNotCapable = errors.New("dispatcher worker does not satisfy task requirements")
var taskVerify = verifyTaskResult
var taskLand = func(ctx context.Context, worktree, base, testCommand string) ([]byte, error) {
	args := []string{"land", "--base", base}
	if testCommand != "" {
		args = append(args, "--test", testCommand)
	}
	cmd := exec.CommandContext(ctx, "memro", args...)
	cmd.Dir = worktree
	return cmd.CombinedOutput()
}
var taskSend = func(ctx context.Context, to, text, from string) error {
	cmd := exec.CommandContext(ctx, "memro", "send", to, text, "--from", from)
	return cmd.Run()
}

type coordinatedTask struct {
	ID            string   `json:"id"`
	Repo          string   `json:"repo"`
	Title         string   `json:"title"`
	Brief         string   `json:"brief"`
	TestCommand   *string  `json:"test_command"`
	After         []string `json:"after"`
	Base          string   `json:"base"`
	Machine       string   `json:"machine"`
	Assignee      string   `json:"assignee"`
	State         string   `json:"state"`
	Review        string   `json:"review"`
	Reviewer      *string  `json:"reviewer"`
	BlockedReason string   `json:"blocked_reason"`
	CreatedBy     struct {
		Kind   string `json:"kind"`
		UserID string `json:"user_id"`
		Name   string `json:"name"`
	} `json:"created_by"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
	Requires  struct {
		Tool      string   `json:"tool"`
		Repos     []string `json:"repos"`
		CanCommit bool     `json:"can_commit"`
	} `json:"requires"`
	RetryPolicy struct {
		MaxAttempts int      `json:"max_attempts"`
		On          []string `json:"on"`
	} `json:"retry_policy"`
	Attempt  *taskAttempt    `json:"attempt"`
	Question json.RawMessage `json:"question"`
	Result   struct {
		Branch string  `json:"branch"`
		Commit string  `json:"commit"`
		PRURL  *string `json:"pr_url"`
		Tests  struct {
			Command string `json:"command"`
			Status  string `json:"status"`
			Summary string `json:"summary"`
		} `json:"tests"`
		Summary      string           `json:"summary"`
		Verification taskVerification `json:"verification"`
	} `json:"result"`
}

type taskAttempt struct {
	ID     string `json:"attempt_id"`
	Worker struct {
		Machine string `json:"machine"`
		Session string `json:"session"`
		Kind    string `json:"kind"`
	} `json:"worker"`
	ClaimedAt      time.Time `json:"claimed_at"`
	HeartbeatAt    time.Time `json:"heartbeat_at"`
	LeaseExpiresAt time.Time `json:"lease_expires_at"`
}

type taskListResponse struct {
	Tasks []coordinatedTask `json:"tasks"`
}

type taskCoordinator struct {
	m             *memro
	machine       string
	attemptID     string
	workerSession string
}

type registeredWorker struct {
	WorkerID  string       `json:"worker_id"`
	Machine   string       `json:"machine"`
	Tools     []workerTool `json:"tools"`
	Repos     []string     `json:"repos"`
	SlotsFree int          `json:"slots_free"`
}

type workerTool struct {
	Kind      string `json:"kind"`
	Model     string `json:"model"`
	CanCommit bool   `json:"can_commit"`
	Sandbox   string `json:"sandbox"`
}

func (d taskCoordinator) registerWorker(ctx context.Context, cwd string) error {
	worker, err := d.workerRegistration(cwd)
	if err != nil {
		return err
	}
	return d.m.call(ctx, "/coordination/workers", worker, d.workerSession, nil)
}

func (d taskCoordinator) workerRegistration(cwd string) (registeredWorker, error) {
	tools := []workerTool{}
	if os.Getenv("MEMROD_FAKE_AGENT") != "" {
		kind := cmp(strings.TrimSpace(os.Getenv("MEMROD_FAKE_AGENT_KIND")), "claude")
		if kind != "claude" && kind != "codex" {
			return registeredWorker{}, fmt.Errorf("MEMROD_FAKE_AGENT_KIND must be claude or codex, got %q", kind)
		}
		tools = append(tools, workerTool{Kind: kind, CanCommit: false, Sandbox: "workspace-write"})
	} else {
		for _, kind := range []string{"claude", "codex"} {
			if _, err := exec.LookPath(kind); err != nil {
				continue
			}
			model := os.Getenv("MEMRO_" + strings.ToUpper(kind) + "_MODEL")
			tools = append(tools, workerTool{Kind: kind, Model: model, CanCommit: false, Sandbox: "workspace-write"})
		}
	}
	var repos []string
	if repo := repoOf(cwd); repo != "" {
		repos = append(repos, repo)
	}
	free := 0
	limits, err := readLimits()
	if err != nil {
		return registeredWorker{}, fmt.Errorf("read dispatcher worker limits: %w", err)
	}
	free = limits.agents
	if snapshot, err := localScheduler(limits).inspect(); err == nil {
		free = max(0, limits.agents-snapshot.active)
	}
	worker := registeredWorker{
		WorkerID: workerID(d.machine), Machine: d.machine, Tools: tools, Repos: repos,
		SlotsFree: free,
	}
	return worker, nil
}

func workerID(machine string) string {
	sum := sha256.Sum256([]byte(machine))
	return "wkr_" + hex.EncodeToString(sum[:8])
}

func (d taskCoordinator) transition(ctx context.Context, t coordinatedTask, to string, note any, result any) error {
	body := map[string]any{"to": to, "note": redactTaskNote(note)}
	if d.attemptID != "" {
		body["attempt_id"] = d.attemptID
	}
	if result != nil {
		// The API accepts the main branch commit as a top-level transition
		// field. Keep it out of TaskResult, where it would be ignored and the
		// dependent task would retain its stale base.
		if resultMap, ok := result.(map[string]any); ok {
			if mainCommit, exists := resultMap["main_commit"]; exists {
				body["main_commit"] = mainCommit
				resultMap = make(map[string]any, len(resultMap)-1)
				for key, value := range result.(map[string]any) {
					if key != "main_commit" {
						resultMap[key] = value
					}
				}
				body["result"] = resultMap
			} else {
				body["result"] = redactTaskNote(resultMap)
			}
		} else {
			body["result"] = result
		}
	}
	return d.m.call(ctx, "/coordination/tasks/"+t.ID+"/transition", body, d.workerSession, nil)
}

func redactTaskNote(note any) any {
	switch value := note.(type) {
	case string:
		return redactTask(value)
	case map[string]any:
		out := make(map[string]any, len(value))
		for key, item := range value {
			if key == "summary" {
				if summary, ok := item.(string); ok {
					out[key] = clip(redactTask(summary), 2000)
					continue
				}
			}
			out[key] = item
		}
		return out
	default:
		return note
	}
}

// claim is the only operation that may take a task from ready. The server
// atomically checks state and machine targeting and returns 409 to a loser.
func (d taskCoordinator) claim(ctx context.Context, t coordinatedTask) (taskAttempt, error) {
	kind := t.Requires.Tool
	if strings.HasPrefix(t.Assignee, "any:") {
		kind = strings.TrimPrefix(t.Assignee, "any:")
	} else if t.Assignee != "" {
		kind = strings.SplitN(t.Assignee, ":", 2)[0]
	}
	if kind != "claude" && kind != "codex" {
		if _, err := exec.LookPath("codex"); err == nil {
			kind = "codex"
		} else {
			kind = "claude"
		}
	}
	key, err := d.idempotencyKey(t)
	if err != nil {
		return taskAttempt{}, err
	}
	for claimTry := 0; claimTry < 2; claimTry++ {
		claimKey := key
		if claimTry == 1 {
			claimKey += "-reclaim"
		}
		var raw json.RawMessage
		claim := map[string]string{"machine": d.machine, "kind": kind, "idempotency_key": claimKey}
		if err := d.m.call(ctx, "/coordination/tasks/"+t.ID+"/claim", claim, d.workerSession, &raw); err != nil {
			if strings.Contains(err.Error(), `"error":"not_capable"`) || strings.Contains(err.Error(), `"error": "not_capable"`) {
				return taskAttempt{}, fmt.Errorf("%w: %v", errTaskNotCapable, err)
			}
			if claimTry == 0 && strings.Contains(err.Error(), ": 409 ") {
				var currentRaw json.RawMessage
				if refreshErr := d.m.call(ctx, "/coordination/tasks/"+t.ID, nil, d.workerSession, &currentRaw); refreshErr == nil {
					current, decodeErr := decodeTask(currentRaw)
					if decodeErr == nil && current.State == "ready" && (current.Attempt == nil || current.Attempt.ID == "") {
						continue
					}
				}
			}
			return taskAttempt{}, err
		}
		attempt, err := decodeClaimAttempt(raw, d.machine, d.workerSession, kind)
		if errors.Is(err, errTaskClaimMissingAttempt) && claimTry == 0 {
			// A stale idempotency row can return the ready task with no current
			// attempt after recovery. Retry once with a distinct key so the
			// server creates a fresh attempt instead of replaying that response.
			continue
		}
		return attempt, err
	}
	return taskAttempt{}, errTaskClaimMissingAttempt
}

func (d taskCoordinator) idempotencyKey(t coordinatedTask) (string, error) {
	seed := d.machine + "\x00" + t.ID
	if !t.UpdatedAt.IsZero() {
		// Recovery updates the task timestamp and clears its current attempt.
		// Use that generation to avoid replaying an older idempotency row when
		// this task is claimed again after retry.
		seed += "\x00generation\x00" + t.UpdatedAt.UTC().Format(time.RFC3339Nano)
	} else if t.State == "ready" && t.Attempt != nil {
		seed += "\x00retry\x00" + t.Attempt.ID
	}
	sum := sha256.Sum256([]byte(seed))
	return "memrod-" + hex.EncodeToString(sum[:16]), nil
}

func decodeClaimAttempt(raw json.RawMessage, machine, session, kind string) (taskAttempt, error) {
	current, err := decodeTask(raw)
	if err != nil {
		return taskAttempt{}, err
	}
	if current.Attempt == nil {
		current.Attempt = &taskAttempt{}
	}
	if current.Attempt.ID == "" {
		var response struct {
			AttemptID string `json:"attempt_id"`
		}
		_ = json.Unmarshal(raw, &response)
		current.Attempt.ID = response.AttemptID
	}
	if current.Attempt.ID == "" {
		return taskAttempt{}, errTaskClaimMissingAttempt
	}
	if current.Attempt.Worker.Machine == "" {
		current.Attempt.Worker.Machine = machine
	}
	if current.Attempt.Worker.Session == "" {
		current.Attempt.Worker.Session = session
	}
	if current.Attempt.Worker.Kind == "" {
		current.Attempt.Worker.Kind = kind
	}
	return *current.Attempt, nil
}

func (d taskCoordinator) tasks(ctx context.Context, state string) ([]coordinatedTask, error) {
	var raw json.RawMessage
	route := "/coordination/tasks?state=" + state
	if err := d.m.call(ctx, route, nil, d.workerSession, &raw); err != nil {
		return nil, err
	}
	var out taskListResponse
	if err := json.Unmarshal(raw, &out); err == nil && out.Tasks != nil {
		return out.Tasks, nil
	}
	var direct []coordinatedTask
	if err := json.Unmarshal(raw, &direct); err == nil {
		return direct, nil
	}
	return nil, errors.New("task list response did not contain a tasks array")
}

func (d taskCoordinator) question(ctx context.Context, t coordinatedTask, kind, text string) (string, error) {
	if err := d.m.call(ctx, "/coordination/tasks/"+t.ID+"/question", map[string]string{"kind": kind, "text": redactTask(text), "attempt_id": d.attemptID}, d.workerSession, nil); err != nil {
		return "", err
	}
	heartbeat := time.NewTicker(taskHeartbeatEvery)
	defer heartbeat.Stop()
	for {
		var raw json.RawMessage
		if err := d.m.call(ctx, "/coordination/tasks/"+t.ID, nil, d.workerSession, &raw); err != nil {
			return "", err
		}
		current, err := decodeTask(raw)
		if err != nil {
			return "", err
		}
		var q struct {
			Answer string `json:"answer"`
		}
		if len(current.Question) > 0 {
			_ = json.Unmarshal(current.Question, &q)
		}
		if q.Answer != "" {
			if err := d.transition(ctx, t, "running", "received task answer", nil); err != nil {
				return "", err
			}
			return q.Answer, nil
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-heartbeat.C:
			if err := d.heartbeat(ctx, t.ID); err != nil {
				return "", err
			}
		case <-time.After(dispatchEvery):
		}
	}
}

func (d taskCoordinator) heartbeat(ctx context.Context, id string) error {
	return d.m.call(ctx, "/coordination/tasks/"+id+"/attempts/"+d.attemptID+"/heartbeat", map[string]string{"attempt_id": d.attemptID}, d.workerSession, nil)
}

func decodeTask(raw json.RawMessage) (coordinatedTask, error) {
	var t coordinatedTask
	if err := json.Unmarshal(raw, &t); err != nil {
		return t, err
	}
	if t.ID != "" {
		return t, nil
	}
	var envelope struct {
		Task coordinatedTask `json:"task"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return t, err
	}
	if envelope.Task.ID == "" {
		return t, errors.New("task response did not contain a task")
	}
	return envelope.Task, nil
}

func (d taskCoordinator) latestReviewNote(ctx context.Context, id string) (string, error) {
	var response struct {
		Events []struct {
			Type      string `json:"type"`
			AttemptID string `json:"attempt_id"`
			To        string `json:"to"`
			Note      string `json:"note"`
		} `json:"events"`
	}
	if err := d.m.call(ctx, "/coordination/tasks/"+id+"/events", nil, d.workerSession, &response); err != nil {
		return "", err
	}
	for i := len(response.Events) - 1; i >= 0; i-- {
		event := response.Events[i]
		if event.Type == "review_decision" && event.AttemptID == d.attemptID && event.To == "changes_requested" {
			// A blank decision is valid and supersedes earlier instructions.
			return redactTask(event.Note), nil
		}
	}
	// Older histories can lack attempt IDs. Retry only a failed fetch.
	return "", nil
}

func (d taskCoordinator) runTask(ctx context.Context, t coordinatedTask, cwd string, out io.Writer) error {
	lock, err := lockTask(t.ID)
	if err != nil {
		return err
	}
	defer lock.Close()
	var raw json.RawMessage
	if err := d.m.call(ctx, "/coordination/tasks/"+t.ID, nil, d.workerSession, &raw); err != nil {
		return err
	}
	current, err := decodeTask(raw)
	if err != nil {
		return err
	}
	changesRequested := current.State == "changes_requested"
	if current.State != "ready" && !changesRequested {
		return fmt.Errorf("%w: task is now %s", errTaskAssignment, current.State)
	}
	t = current
	var attempt taskAttempt
	if changesRequested {
		if t.Attempt == nil || t.Attempt.ID == "" {
			return errors.New("changes-requested task has no current attempt")
		}
		attempt = *t.Attempt
	} else {
		attempt, err = d.claim(ctx, t)
		if err != nil {
			if errors.Is(err, errTaskNotCapable) {
				return err
			}
			return fmt.Errorf("%w: %v", errTaskAssignment, err)
		}
	}
	d.attemptID = attempt.ID
	d.workerSession = attempt.Worker.Session
	brief := t.Title + "\n\n" + t.Brief
	if changesRequested {
		// Read feedback before moving to running so the next dispatch
		// can retry a temporary history failure without losing the review.
		note, err := d.latestReviewNote(ctx, t.ID)
		if err != nil {
			return fmt.Errorf("load review feedback: %w", err)
		}
		if note != "" {
			brief += "\n\nReviewer requested these changes:\n" + note
		}
	}
	failAttempt := func(err error) error {
		_ = d.transition(ctx, t, "failed", "Worker stopped with a known error.", map[string]any{"summary": "Worker failed; inspect the local dispatcher log."})
		return err
	}
	assignedSession := t.Assignee != "" && !strings.HasPrefix(t.Assignee, "any:")
	agent := strings.TrimPrefix(t.Assignee, "any:")
	if assignedSession {
		agent = strings.SplitN(t.Assignee, ":", 2)[0]
	} else if t.Requires.Tool != "" {
		agent = t.Requires.Tool
	}
	if agent == "" {
		if _, err := exec.LookPath("codex"); err == nil {
			agent = "codex"
		} else if _, err := exec.LookPath("claude"); err == nil {
			agent = "claude"
		}
	}
	if !assignedSession && agent != "codex" && agent != "claude" {
		return failAttempt(fmt.Errorf("unsupported task adapter %q (available: any:codex, any:claude)", agent))
	}
	branch := "memro/task-" + safeBranch(t.ID)
	root := git(cwd, "rev-parse", "--show-toplevel")
	if root == "" {
		return failAttempt(fmt.Errorf("%s is not inside a git repository", cwd))
	}
	if changesRequested && t.Result.Verification.Base != "" {
		t.Base = t.Result.Verification.Base
	} else {
		t.Base, err = resolveTaskBase(ctx, root, t.Base)
		if err != nil {
			return failAttempt(err)
		}
	}
	worktree := filepath.Join(memroDir("worktrees"), filepath.Base(root)+"-task-"+safeBranch(t.ID))
	if err := taskWorktree(root, worktree, branch, t.Base); err != nil {
		return failAttempt(err)
	}
	if err := d.transition(ctx, t, "running", "agent started in "+worktree, nil); err != nil {
		return failAttempt(err)
	}
	if t.ID != "" {
		brief += "\n\nMemro task ID: " + t.ID
	}
	verificationNote := ""
	maxAgentRuns := t.RetryPolicy.MaxAttempts
	if maxAgentRuns < 1 {
		maxAgentRuns = 1
	}
	agentRuns := 0
	for {
		if agentRuns >= maxAgentRuns {
			return fmt.Errorf("verification retry limit reached after %d agent run(s)", agentRuns)
		}
		agentRuns++
		cycleBrief := brief
		if verificationNote != "" {
			cycleBrief += "\n\nDispatcher verification failed; fix the issue and complete the task again:\n" + verificationNote
		}
		if assignedSession {
			instructions := fmt.Sprintf("Memro assigned task %s (attempt %s). Work from the task worktree %s on branch %s.\n\n%s", t.ID, d.attemptID, worktree, branch, cycleBrief)
			if err := taskSend(ctx, t.Assignee, instructions, "memrod-task:"+t.ID); err != nil {
				return failAttempt(fmt.Errorf("deliver task to session %s: %w", t.Assignee, err))
			}
			if err := d.waitForSession(ctx, t, out); err != nil {
				return failAttempt(err)
			}
		} else {
			// The ordinary run path acquires Phase 1 admission and drives the
			// provider. Task worktree and callbacks stay outside its sandbox.
			runCtx, cancel := context.WithCancel(ctx)
			heartbeatDone := make(chan struct{})
			heartbeatErr := make(chan error, 1)
			go func() {
				defer close(heartbeatDone)
				ticker := time.NewTicker(taskHeartbeatEvery)
				defer ticker.Stop()
				for {
					select {
					case <-runCtx.Done():
						return
					case <-ticker.C:
						if err := d.heartbeat(runCtx, t.ID); err != nil {
							select {
							case heartbeatErr <- err:
							default:
							}
							cancel()
							return
						}
					}
				}
			}()
			runErr := run(runCtx, runOptions{agent: agent, task: cycleBrief, here: true, worktree: worktree, taskID: t.ID, taskCoordinator: &d}, nil, out)
			cancel()
			<-heartbeatDone
			select {
			case hbErr := <-heartbeatErr:
				if runErr == nil {
					runErr = fmt.Errorf("task attempt heartbeat failed: %w", hbErr)
				}
			default:
			}
			if runErr != nil {
				return failAttempt(runErr)
			}
		}
		commit, err := commitTask(worktree, branch)
		if err != nil {
			return failAttempt(err)
		}
		if err := d.completedWork(ctx, t, branch, commit, worktree, cwd, out); err != nil {
			if errors.Is(err, errTaskVerification) {
				verificationNote = strings.TrimPrefix(err.Error(), errTaskVerification.Error()+": ")
				if agentRuns >= maxAgentRuns {
					return fmt.Errorf("verification retry limit reached after %d agent run(s): %w", agentRuns, err)
				}
				continue
			}
			return err
		}
		return nil
	}
}

func (d taskCoordinator) completedWork(ctx context.Context, t coordinatedTask, branch, commit, worktree, root string, out io.Writer) error {
	var testCommand string
	if t.TestCommand != nil {
		testCommand = *t.TestCommand
	}
	verification, verifyErr := taskVerify(ctx, root, worktree, t.Base, commit, testCommand, d.machine)
	if verifyErr != nil {
		var failure *verificationError
		if !errors.As(verifyErr, &failure) {
			failure = &verificationError{Reason: "tests_failed", Summary: summarizeLandOutput([]byte(verifyErr.Error()))}
		}
		result := map[string]any{"branch": branch, "commit": commit, "pr_url": nil,
			"tests":   map[string]string{"command": "", "status": "not_run", "summary": "Agent-reported test results are display-only."},
			"summary": "Dispatcher verification failed.", "verification": verification}
		note := map[string]any{"kind": "verification_failed", "reason": failure.Reason, "summary": clip(redactTask(failure.Summary), 2000)}
		if err := d.transition(ctx, t, "running", note, result); err != nil {
			return err
		}
		var currentRaw json.RawMessage
		if err := d.m.call(ctx, "/coordination/tasks/"+t.ID, nil, d.workerSession, &currentRaw); err != nil {
			return err
		}
		current, err := decodeTask(currentRaw)
		if err != nil {
			return err
		}
		if current.State == "needs_attention" {
			return fmt.Errorf("verification exhausted retry_policy.max_attempts: %s", note["summary"])
		}
		if current.State != "running" {
			return fmt.Errorf("verification failure transition returned unexpected state %s", current.State)
		}
		return fmt.Errorf("%w: %s", errTaskVerification, note["summary"])
	}
	// With a task verifier key (#361) this verification is trusted, so a
	// review:none task can auto-approve. Without one it stays self-reported:
	// a person approves. The worker's own key can't send a trusted one.
	if key := os.Getenv("MEMROD_VERIFIER_KEY"); key != "" {
		verifier := &memro{api: d.m.api, key: key, client: d.m.client}
		if err := verifier.call(ctx, "/coordination/tasks/"+t.ID+"/verify", map[string]any{"attempt_id": d.attemptID, "verification": verification}, d.workerSession, nil); err != nil {
			fmt.Fprintf(os.Stderr, "memrod: trusted verification for task %s failed, a person will approve it: %v\n", t.ID, err)
		}
	}
	result := map[string]any{"branch": branch, "commit": commit, "pr_url": nil,
		"tests": map[string]string{"command": "", "status": "not_run", "summary": "Agent-reported test results are display-only."}, "summary": "Agent completed the task.", "verification": verification}
	if err := d.transition(ctx, t, "review_required", "agent completed work and it was committed", result); err != nil {
		return err
	}
	if t.Review == "agent" && t.Reviewer != nil && *t.Reviewer != "" {
		diff := git(worktree, "diff", "--stat", t.Base+".."+commit)
		message := fmt.Sprintf("Review request for Memro task %s (attempt %s). Branch %s, commit %s. Please send your review findings to the human reviewer.\n\nDiff summary:\n%s", t.ID, d.attemptID, branch, commit, redactTask(diff))
		if err := taskSend(ctx, *t.Reviewer, message, "memrod-task:"+t.ID); err != nil {
			fmt.Fprintf(out, "task %s: couldn't notify reviewer %s: %v\n", t.ID, *t.Reviewer, err)
		}
	}
	return nil
}

func (d taskCoordinator) waitForSession(ctx context.Context, t coordinatedTask, out io.Writer) error {
	sawBusy, lastQuestion := false, ""
	lastHeartbeat := time.Now()
	for {
		if time.Since(lastHeartbeat) >= taskHeartbeatEvery {
			if err := d.heartbeat(ctx, t.ID); err != nil {
				return err
			}
			lastHeartbeat = time.Now()
		}
		var active struct {
			Claims []struct {
				Resource string         `json:"resource"`
				Reason   string         `json:"reason"`
				Status   map[string]any `json:"status"`
			} `json:"claims"`
		}
		route := "/coordination/active?resource=" + "agents/" + t.Assignee
		if err := d.m.call(ctx, route, nil, t.Assignee, &active); err != nil {
			return err
		}
		state, reason := "", ""
		for _, c := range active.Claims {
			if c.Resource != "agents/"+t.Assignee {
				continue
			}
			reason = c.Reason
			state, _ = c.Status["state"].(string)
			break
		}
		if state == "working" || strings.HasPrefix(reason, "working") {
			sawBusy = true
		}
		if state == "waiting_for_you" || strings.HasPrefix(reason, "waiting for you") {
			prompt := reason
			if i := strings.Index(prompt, " — "); i >= 0 {
				prompt = prompt[i+len(" — "):]
			}
			if prompt == lastQuestion {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(dispatchEvery):
				}
				continue
			}
			lastQuestion = prompt
			kind := "question"
			if strings.Contains(prompt, "Approve:") {
				kind = "approval"
			}
			answer, err := d.question(ctx, t, kind, prompt)
			if err != nil {
				return err
			}
			if err := taskSend(ctx, t.Assignee, answer, "memrod-task:"+t.ID); err != nil {
				return err
			}
			sawBusy = true
		}
		if sawBusy && (state == "idle" || strings.HasPrefix(reason, "idle") || (len(active.Claims) == 0 && reason == "")) {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(dispatchEvery):
		}
	}
}

func lockTask(id string) (*os.File, error) {
	dir := memroDir("dispatch", "tasks")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, safeBranch(id)+".lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if _, err := lockFile(f, true); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func (d taskCoordinator) dispatch(ctx context.Context, cwd string, out io.Writer, once bool) error {
	worker, err := d.workerRegistration(cwd)
	if err != nil {
		return fmt.Errorf("prepare dispatcher worker: %w", err)
	}
	d.workerSession = "memrod:" + worker.WorkerID
	if err := d.m.call(ctx, "/coordination/workers", worker, d.workerSession, nil); err != nil {
		return fmt.Errorf("register dispatcher worker: %w", err)
	}
	if once {
		kinds := make([]string, 0, len(worker.Tools))
		for _, tool := range worker.Tools {
			kinds = append(kinds, tool.Kind)
		}
		fmt.Fprintf(out, "dispatcher registered machine=%s tools=%v repos=%v slots_free=%d\n", d.machine, kinds, worker.Repos, worker.SlotsFree)
	}
	workerCtx, stopWorker := context.WithCancel(ctx)
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		ticker := time.NewTicker(taskHeartbeatEvery)
		defer ticker.Stop()
		for {
			select {
			case <-workerCtx.Done():
				return
			case <-ticker.C:
				_ = d.registerWorker(workerCtx, cwd)
			}
		}
	}()
	defer func() { stopWorker(); <-workerDone }()
	for {
		approved, err := d.tasks(ctx, "approved")
		if err != nil {
			return err
		}
		for _, t := range approved {
			if err := d.land(ctx, t, cwd, out); err != nil {
				fmt.Fprintf(out, "task %s land failed: %v\n", t.ID, err)
			}
		}
		ready, err := d.tasks(ctx, "ready")
		if err != nil {
			return err
		}
		if once {
			fmt.Fprintf(out, "dispatcher found %d ready task(s)\n", len(ready))
		}
		for _, t := range ready {
			if t.Machine != "" && t.Machine != d.machine {
				fmt.Fprintf(out, "task %s skipped: assigned machine %s, this worker is %s\n", t.ID, t.Machine, d.machine)
				continue
			}
			if err := d.runTask(ctx, t, cwd, out); err != nil {
				if errors.Is(err, errTaskNotCapable) {
					fmt.Fprintf(out, "task %s skipped: %v\n", t.ID, err)
					continue
				}
				fmt.Fprintf(out, "task %s failed: %v\n", t.ID, err)
			}
		}
		changes, err := d.tasks(ctx, "changes_requested")
		if err != nil {
			return err
		}
		for _, t := range changes {
			if t.Machine != "" && t.Machine != d.machine {
				continue
			}
			if err := d.runTask(ctx, t, cwd, out); err != nil {
				fmt.Fprintf(out, "task %s changes run failed: %v\n", t.ID, err)
			}
		}
		if once {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(dispatchEvery):
		}
	}
}

func (d taskCoordinator) land(ctx context.Context, t coordinatedTask, cwd string, out io.Writer) error {
	base := t.Result.Verification.Base
	if base == "" {
		base = t.Base
	}
	if t.Result.Branch == "" || base == "" {
		return errors.New("approved task is missing branch or base")
	}
	// The commit, base and branch come from the server: hex commits, no options.
	if !commitHash(t.Result.Commit) || strings.HasPrefix(base, "-") || strings.HasPrefix(t.Result.Branch, "-") {
		return errors.New("approved task has an invalid commit, base or branch")
	}
	root := git(cwd, "rev-parse", "--show-toplevel")
	if root == "" {
		return errors.New("dispatcher directory is not inside a git repository")
	}
	// Land only this repository's tasks, and only work done here or in a hosted workspace.
	if t.Repo != "" && t.Repo != repoOf(cwd) {
		fmt.Fprintf(out, "task %s skipped: it is for %s, this is %s\n", t.ID, t.Repo, repoOf(cwd))
		return nil
	}
	if t.Attempt != nil && t.Attempt.Worker.Machine != "" && t.Attempt.Worker.Machine != d.machine && !strings.HasPrefix(t.Attempt.Worker.Machine, "workspace:") {
		fmt.Fprintf(out, "task %s skipped: worked on %s, this worker is %s\n", t.ID, t.Attempt.Worker.Machine, d.machine)
		return nil
	}
	worktree := filepath.Join(memroDir("worktrees"), filepath.Base(root)+"-task-"+safeBranch(t.ID))
	if t.Attempt != nil {
		d.attemptID = t.Attempt.ID
		d.workerSession = t.Attempt.Worker.Session
	}
	if d.attemptID == "" {
		return errors.New("approved task has no current attempt")
	}
	var grant struct {
		ExportURL string    `json:"export_url"`
		Token     string    `json:"token"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	if err := d.m.call(ctx, "/coordination/tasks/"+t.ID+"/land", map[string]string{"attempt_id": d.attemptID}, d.workerSession, &grant); err != nil {
		return err
	}
	if grant.ExportURL == "" || grant.Token == "" {
		return d.failLanding(ctx, t, errors.New("land authorization response did not contain export_url and token"))
	}
	localCommit := git(root, "rev-parse", "--verify", t.Result.Commit+"^{commit}") == t.Result.Commit
	workspaceAttempt := t.Attempt != nil && strings.HasPrefix(t.Attempt.Worker.Machine, "workspace:")
	needsBundle := workspaceAttempt || !localCommit
	if needsBundle {
		if err := fetchTaskBundle(ctx, d.m.client, d.m.api, grant.ExportURL, grant.Token, root, t.Result.Commit); err != nil {
			if strings.Contains(err.Error(), "bundle export returned 501") {
				return d.failLanding(ctx, t, errors.New("bundle export not available on this server; the task ran elsewhere"))
			}
			return d.failLanding(ctx, t, fmt.Errorf("fetch approved task bundle: %w", err))
		}
	}
	if git(worktree, "rev-parse", "--show-toplevel") == "" {
		if err := os.MkdirAll(filepath.Dir(worktree), 0o700); err != nil {
			return d.failLanding(ctx, t, fmt.Errorf("prepare local landing worktree: %w", err))
		}
		if err := taskWorktree(root, worktree, t.Result.Branch, t.Result.Commit); err != nil {
			return d.failLanding(ctx, t, fmt.Errorf("prepare local landing worktree: %w", err))
		}
	} else if git(worktree, "rev-parse", "HEAD") != t.Result.Commit {
		cmd := exec.Command("git", "-C", worktree, "checkout", "-B", t.Result.Branch, t.Result.Commit)
		if output, err := cmd.CombinedOutput(); err != nil {
			return d.failLanding(ctx, t, fmt.Errorf("prepare local landing worktree: %s: %w", strings.TrimSpace(string(output)), err))
		}
	}
	combined, err := taskLand(ctx, worktree, base, t.Result.Verification.Tests.Command)
	if len(combined) > 0 {
		fmt.Fprint(out, string(combined))
	}
	if err != nil {
		summary := summarizeLandOutput(combined)
		if summary == "" {
			summary = redactTask(err.Error())
		}
		return d.failLanding(ctx, t, errors.New(summary))
	}
	commit := git(worktree, "rev-parse", "HEAD")
	if commit == "" {
		return d.failLanding(ctx, t, errors.New("memro land completed but main commit could not be resolved"))
	}
	result := map[string]any{"branch": t.Result.Branch, "commit": t.Result.Commit, "pr_url": t.Result.PRURL,
		"tests": t.Result.Tests, "summary": t.Result.Summary, "verification": t.Result.Verification, "main_commit": commit}
	return d.transition(ctx, t, "completed", "main updated after land checks", result)
}

func (d taskCoordinator) failLanding(ctx context.Context, t coordinatedTask, cause error) error {
	summary := clip(redactTask(cause.Error()), 2000)
	if err := d.transition(ctx, t, "failed", map[string]any{"kind": "land_failed", "summary": summary}, nil); err != nil {
		return fmt.Errorf("%s (also failed to record land failure: %w)", summary, err)
	}
	return fmt.Errorf("land failed: %s", summary)
}

// maxBundleBytes bounds a downloaded task bundle.
const maxBundleBytes = 512 << 20

func fetchTaskBundle(ctx context.Context, client *http.Client, api, exportURL, token, root, commit string) error {
	url := exportURL
	if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
		url = strings.TrimRight(api, "/") + "/" + strings.TrimLeft(url, "/")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	// The grant token goes only to the Memro API this worker uses.
	if apiURL, err := neturl.Parse(api); err != nil || req.URL.Scheme != apiURL.Scheme || req.URL.Host != apiURL.Host {
		return fmt.Errorf("task bundle is not on %s", api)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	response, err := client.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("bundle export returned %d", response.StatusCode)
	}
	bundle, err := os.CreateTemp("", "memro-task-*.bundle")
	if err != nil {
		return err
	}
	name := bundle.Name()
	defer os.Remove(name)
	if n, err := io.Copy(bundle, io.LimitReader(response.Body, maxBundleBytes+1)); err != nil || n > maxBundleBytes {
		if err == nil {
			err = fmt.Errorf("task bundle is larger than %d MiB", maxBundleBytes>>20)
		}
		bundle.Close()
		return err
	}
	if err := bundle.Close(); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, "git", "-C", root, "fetch", "--no-tags", "--", name, commit)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("git fetch bundle: %s: %w", strings.TrimSpace(string(output)), err)
	}
	if git(root, "rev-parse", "--verify", commit+"^{commit}") == "" {
		return errors.New("bundle did not provide the approved result commit")
	}
	return nil
}

// Task results and events keep a short, redacted diagnostic summary. The full
// combined output remains local to the dispatcher and is printed for the user.
func summarizeLandOutput(output []byte) string {
	lines := strings.FieldsFunc(string(output), func(r rune) bool { return r == '\n' || r == '\r' })
	if len(lines) > 12 {
		lines = lines[len(lines)-12:]
	}
	return clip(redactTask(strings.TrimSpace(strings.Join(lines, " "))), 1200)
}

type taskVerification struct {
	Commit       string   `json:"commit"`
	Base         string   `json:"base"`
	IsDescendant bool     `json:"is_descendant"`
	DiffFiles    []string `json:"diff_files"`
	Tests        struct {
		Command  string `json:"command"`
		Status   string `json:"status"`
		ExitCode int    `json:"exit_code"`
		Summary  string `json:"summary"`
	} `json:"tests"`
	VerifiedBy string    `json:"verified_by"`
	At         time.Time `json:"at"`
}

type verificationError struct{ Reason, Summary string }

func (e *verificationError) Error() string { return e.Summary }

func verifyTaskResult(ctx context.Context, root, worktree, base, commit, testCommand, machine string) (taskVerification, error) {
	v := taskVerification{Commit: commit, Base: base, VerifiedBy: "memrod@" + machine, At: time.Now().UTC()}
	v.Tests.Status = "not_run"
	v.Tests.Summary = "No land test command is configured or detected."

	if got := git(worktree, "rev-parse", "--verify", commit+"^{commit}"); got == "" {
		return v, &verificationError{Reason: "not_descendant", Summary: "reported result commit does not exist"}
	}
	if got := git(worktree, "rev-parse", "--verify", base+"^{commit}"); got == "" {
		return v, &verificationError{Reason: "not_descendant", Summary: "task base commit does not exist"}
	}
	if err := exec.Command("git", "-C", worktree, "merge-base", "--is-ancestor", base, commit).Run(); err != nil {
		return v, &verificationError{Reason: "not_descendant", Summary: "result commit is not a descendant of the task base"}
	}
	v.IsDescendant = true
	diff := strings.Fields(git(worktree, "diff", "--name-only", base, commit))
	if len(diff) == 0 {
		return v, &verificationError{Reason: "empty_diff", Summary: "reported result commit has an empty diff from the task base"}
	}
	v.DiffFiles = make([]string, 0, len(diff))
	for _, name := range diff {
		v.DiffFiles = append(v.DiffFiles, clip(redactTask(name), 2000))
	}

	// This machine decides what runs on it: the task's command (set on the server)
	// runs only when it is the one this machine would run anyway.
	command := localLandTest(root)
	if asked := strings.TrimSpace(testCommand); asked != "" && asked != command {
		v.Tests.Command = clip(redactTask(asked), 2000)
		return v, &verificationError{Reason: "test_command_not_allowed", Summary: "The task's test command isn't this machine's: put it in .memro/land-test (or MEMRO_LAND_TEST_COMMAND) to allow it."}
	}
	v.Tests.Command = clip(redactTask(command), 2000)
	if command == "" {
		return v, nil
	}
	cmd, err := sandboxedTest(ctx, command, worktree)
	if err != nil {
		return v, &verificationError{Reason: "test_sandbox_unavailable", Summary: err.Error()}
	}
	output, err := cmd.CombinedOutput()
	if err != nil {
		v.Tests.Status = "failed"
		v.Tests.ExitCode = 1
		if cmd.ProcessState != nil {
			v.Tests.ExitCode = cmd.ProcessState.ExitCode()
		}
		v.Tests.Summary = summarizeLandOutput(output)
		if v.Tests.Summary == "" {
			v.Tests.Summary = redactTask(err.Error())
		}
		v.Tests.Summary = clip(redactTask(v.Tests.Summary), 2000)
		return v, &verificationError{Reason: "tests_failed", Summary: fmt.Sprintf("verification tests failed: %s", v.Tests.Summary)}
	}
	v.Tests.Status = "passed"
	v.Tests.ExitCode = 0
	v.Tests.Summary = summarizeLandOutput(output)
	if v.Tests.Summary == "" {
		v.Tests.Summary = "Land test command passed."
	}
	return v, nil
}

// Match memro land's .memro/land-test behavior, then use a conservative
// repository-root detector when no explicit test command exists.
// localLandTest is the test command this machine runs before landing work.
func localLandTest(root string) string {
	if command := strings.TrimSpace(os.Getenv("MEMRO_LAND_TEST_COMMAND")); command != "" {
		return command
	}
	if contents, err := os.ReadFile(filepath.Join(root, ".memro", "land-test")); err == nil {
		if command := strings.TrimSpace(strings.SplitN(string(contents), "\n", 2)[0]); command != "" {
			return command
		}
	}
	return detectedLandTest(root)
}

func detectedLandTest(root string) string {
	if _, err := os.Stat(filepath.Join(root, "package.json")); err == nil {
		var pkg struct {
			Scripts map[string]string `json:"scripts"`
		}
		if data, err := os.ReadFile(filepath.Join(root, "package.json")); err == nil && json.Unmarshal(data, &pkg) == nil && pkg.Scripts["test"] != "" {
			return "npm test"
		}
	}
	for _, candidate := range []struct{ file, command string }{
		{"go.mod", "go test ./..."},
		{"pyproject.toml", "pytest"},
		{"pubspec.yaml", "flutter test"},
	} {
		if _, err := os.Stat(filepath.Join(root, candidate.file)); err == nil {
			return candidate.command
		}
	}
	return ""
}

func resolveTaskBase(ctx context.Context, root, base string) (string, error) {
	base = strings.TrimSpace(base)
	if base == "" {
		return "", errors.New("ready task has no base branch or commit")
	}
	branch := strings.TrimPrefix(base, "origin/")
	localRef := "refs/heads/" + branch
	remoteRef := "refs/remotes/origin/" + branch
	localBranch := git(root, "rev-parse", "--verify", localRef+"^{commit}") != ""
	remoteBranch := git(root, "rev-parse", "--verify", remoteRef+"^{commit}") != ""
	origin := git(root, "remote", "get-url", "origin")
	if localBranch || remoteBranch || (origin != "" && !commitHash(base)) {
		if origin != "" {
			refspec := "+refs/heads/" + branch + ":" + remoteRef
			cmd := exec.CommandContext(ctx, "git", "-C", root, "fetch", "--no-tags", "origin", refspec)
			if output, err := cmd.CombinedOutput(); err != nil {
				return "", fmt.Errorf("fetch task base branch %q: %s: %w", branch, strings.TrimSpace(string(output)), err)
			}
		}
		resolved := git(root, "rev-parse", "--verify", remoteRef+"^{commit}")
		if resolved == "" {
			resolved = git(root, "rev-parse", "--verify", localRef+"^{commit}")
		}
		if resolved != "" {
			return resolved, nil
		}
	}
	if resolved := git(root, "rev-parse", "--verify", base+"^{commit}"); resolved != "" {
		return resolved, nil
	}
	return "", fmt.Errorf("task base %q is neither an available branch nor a commit", base)
}

func commitHash(value string) bool {
	if len(value) < 7 || len(value) > 64 {
		return false
	}
	for _, char := range value {
		if !strings.ContainsRune("0123456789abcdefABCDEF", char) {
			return false
		}
	}
	return true
}

func taskWorktree(root, dir, branch, base string) error {
	if git(dir, "rev-parse", "--show-toplevel") != "" {
		return nil
	}
	if err := exec.Command("git", "-C", root, "worktree", "add", "-q", "-b", branch, dir, base).Run(); err != nil {
		return fmt.Errorf("create task worktree from server base %s: %w", base, err)
	}
	return nil
}

func safeBranch(s string) string {
	s = strings.TrimSpace(s)
	s = strings.NewReplacer("/", "-", "\\", "-", " ", "-").Replace(s)
	if s == "" {
		return "unknown"
	}
	return s
}

func commitTask(root, branch string) (string, error) {
	if out, err := exec.Command("git", "-C", root, "add", "-A").CombinedOutput(); err != nil {
		return "", fmt.Errorf("git add: %s: %w", strings.TrimSpace(string(out)), err)
	}
	check := exec.Command("git", "-C", root, "diff", "--cached", "--quiet")
	if err := check.Run(); err == nil {
		// A completed task may have committed its own changes. Resolve the
		// commit from its branch rather than manufacturing an empty commit.
	} else {
		cmd := exec.Command("git", "-C", root, "-c", "user.name=Memro dispatcher", "-c", "user.email=dispatcher@memro.local", "commit", "-m", "memro task: "+branch)
		if out, err := cmd.CombinedOutput(); err != nil {
			return "", fmt.Errorf("commit task changes: %s: %w", strings.TrimSpace(string(out)), err)
		}
	}
	commit := git(root, "rev-parse", "HEAD")
	if commit == "" {
		return "", errors.New("could not resolve task commit")
	}
	return commit, nil
}
