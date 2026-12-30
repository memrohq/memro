// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// How often a waiting prompt checks Memro for the user's answer, and how often
// the run renews its status (which the server keeps at most 2 h).
var (
	pollEvery   = 2 * time.Second
	statusEvery = 10 * time.Minute
)

type runOptions struct {
	agent, task     string
	here            bool
	listen          bool     // stay idle after the task and take the next inbox message as a turn
	extra           []string // the agent's own flags
	worktree        string
	taskID          string
	taskCoordinator *taskCoordinator
}

// run starts an agent on a task in its own worktree (or here) and answers its
// permission prompts with the user's replies from Memro or this terminal
// (ADR 0039). Memro has no agent loop of its own.
func run(ctx context.Context, o runOptions, terminal io.Reader, stdout io.Writer) (result error) {
	drive := drivers[o.agent]
	if strings.TrimSpace(os.Getenv("MEMROD_FAKE_AGENT")) != "" {
		drive = fakeAgent
	}
	if drive == nil || strings.TrimSpace(o.task) == "" {
		return fmt.Errorf("usage: memrod run <claude|codex> \"<task>\" [--here] [-- <agent flags>]")
	}
	m, err := loadConfig()
	if err != nil {
		return err
	}
	parent := ctx
	ctx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()
	l, err := readLimits()
	if err != nil {
		return err
	}
	release, err := localScheduler(l).acquire(ctx, o.agent, stdout)
	if err != nil {
		return err
	}
	defer func() {
		event := "completed"
		if parent.Err() != nil {
			event = "stopped"
		} else if result != nil {
			event = "failed"
		}
		release(event)
	}()
	stdout = &lockedWriter{w: stdout} // prompts and the agent's output print from different goroutines
	slug := slugOf(o.task)
	cwd, err := os.Getwd()
	if err != nil {
		return err
	}
	if o.worktree != "" {
		cwd = o.worktree
	} else if !o.here {
		if cwd, err = worktree(cwd, slug); err != nil {
			return err
		}
		fmt.Fprintf(stdout, "Worktree: %s\n", cwd)
	}

	// One reader for the terminal, so an answer typed there reaches whichever prompt is open.
	lines := make(chan string, 16) // buffered, so drain sees everything typed so far
	if terminal != nil {
		go func() {
			sc := bufio.NewScanner(terminal)
			for sc.Scan() {
				select {
				case lines <- sc.Text():
				case <-ctx.Done():
					return
				}
			}
		}()
	}

	var (
		session    string
		ready      = make(chan struct{}) // session is known
		asking     sync.Mutex            // one prompt at a time: one answer must not answer two
		stateMu    sync.Mutex
		state      = "working" // what memrod last said, renewed while the run lives
		stateSince = time.Now()
	)
	setStatus := func(st, label string) {
		stateMu.Lock()
		if state != st {
			state, stateSince = st, time.Now()
		}
		since := stateSince
		stateMu.Unlock()
		if o.taskCoordinator != nil {
			_ = m.setTaskStatus(ctx, session, cwd, st, label, since, o.taskID, o.taskCoordinator.attemptID)
		} else {
			_ = m.setStatus(ctx, session, cwd, st, label, since)
		}
	}
	// wait shows the agent as st with label, and returns the first reply from
	// Memro or the terminal ("" if the run was stopped); only a person's reply
	// counts unless anyone.
	wait := func(st, label, prompt string, anyone bool, questionKind, questionText string) string {
		select {
		case <-ready:
		case <-ctx.Done():
			return ""
		}
		asking.Lock()
		defer asking.Unlock()
		// The hook's own "waiting for you" status names the session's task, so
		// the open prompt stands in as the task until it's answered.
		was := cmp(readTask(session), taskOf(o.task))
		label = cmp(label, was)
		writeTask(session, label)
		setStatus(st, label)
		drain(lines) // only what's typed after the question answers it
		fmt.Fprintln(stdout, prompt)
		var reply string
		if o.taskCoordinator != nil {
			t := coordinatedTask{ID: o.taskID}
			if questionText == "" {
				questionText = prompt
			}
			reply, _ = o.taskCoordinator.question(ctx, t, questionKind, questionText)
		} else {
			reply = waitForReply(ctx, m, session, lines, stdout, anyone)
		}
		writeTask(session, was)
		setStatus("working", was)
		return reply
	}
	ask := func(what string) answer {
		reply := wait("waiting for you", "Approve: "+what, fmt.Sprintf("  %s\n  Allow? [y/n, or type an instruction]", what), false, "approval", what)
		if reply == "" {
			return answer{message: "The run was stopped."}
		}
		return parseAnswer(reply)
	}
	// An agent that ends its turn on a question waits for the user's reply,
	// which goes back to it as its next message ("" ends the run).
	question := func(text string) string {
		return wait("waiting for you", "Question: "+clip(spaces.ReplaceAllString(text, " "), 300), "  Reply to continue, or Ctrl-C to end:", false, "question", text)
	}
	// With --listen a finished task leaves the agent idle, and the next message
	// from a person or another agent (on any machine) starts its next turn.
	var idle func() string
	if o.listen {
		idle = func() string {
			return wait("idle", "", "  Done. Listening for messages; type one here, or Ctrl-C to end:", true, "question", "")
		}
	}
	// What the agent does and says reaches the apps only if the account shares activity.
	var act *activity
	if m.sharesActivity(ctx) {
		act = &activity{m: m, limit: l.activityLines}
		if o.taskCoordinator != nil {
			act.taskID, act.attemptID = o.taskID, o.taskCoordinator.attemptID
		}
		fmt.Fprintln(stdout, "Sharing this agent's steps and messages with your Memro apps (turn it off in the apps' settings).")
	}
	out := boundedOutput(l.outputBytes, func(text string, quiet bool) {
		if act != nil {
			kind := "message"
			if quiet {
				kind = "step"
			}
			act.add(kind, strings.TrimPrefix(text, "› "))
		}
		if quiet && isTerminal(stdout) {
			text = "\x1b[2m" + text + "\x1b[0m"
		}
		fmt.Fprintln(stdout, text)
	})

	var attemptID string
	if o.taskCoordinator != nil {
		attemptID = o.taskCoordinator.attemptID
	}
	agent, err := drive(ctx, driverArgs{limits: l, cwd: cwd, task: o.task, taskID: o.taskID, attemptID: attemptID, extra: o.extra, here: o.here, ask: ask, question: question, idle: idle, out: out, cancelPrompts: cancelRun})
	if err != nil {
		return err
	}
	session = agent.session
	fmt.Fprintf(stdout, "Session %s: answer its prompts here or in the Memro app on your phone\n", session)
	close(ready) // prompts wait for this, so they print after the line above
	stopSharing := make(chan struct{})
	// A status lasts at most 2 h on the server: renew it, so a long task or a
	// prompt nobody answered yet stays on the board and in the apps.
	every := statusEvery
	go func() {
		tick := time.NewTicker(every)
		defer tick.Stop()
		for {
			select {
			case <-tick.C:
				stateMu.Lock()
				st, since := state, stateSince
				stateMu.Unlock()
				text := cmp(readTask(session), taskOf(o.task))
				if o.taskCoordinator != nil {
					_ = m.setTaskStatus(ctx, session, cwd, st, text, since, o.taskID, o.taskCoordinator.attemptID)
				} else {
					_ = m.setStatus(ctx, session, cwd, st, text, since)
				}
			case <-stopSharing:
				return
			}
		}
	}()
	if act != nil {
		go func() {
			tick := time.NewTicker(2 * time.Second)
			defer tick.Stop()
			for {
				select {
				case <-tick.C:
					act.flush(ctx, session)
				case <-stopSharing:
					return
				}
			}
		}()
	}

	err = agent.wait()
	close(stopSharing)
	cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if act != nil {
		act.flush(cleanup, session) // the last lines
	}
	_ = m.clearStatus(cleanup, session)
	if !o.here {
		fmt.Fprintf(stdout, "\nDone. The work is on branch memro/%s in %s; from there, `npx memro-cli land` lands it.\n", slug, cwd)
	}
	return err
}

// waitForReply returns the first reply a person sends the session from the
// Memro apps (or, if anyone, a message from another agent), or types in the
// terminal, or "" once the run is stopped.
func waitForReply(ctx context.Context, m *memro, session string, lines <-chan string, stdout io.Writer, anyone bool) string {
	tick := time.NewTicker(pollEvery)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ""
		case t := <-lines:
			if t = strings.TrimSpace(t); t != "" { // a bare Enter isn't an answer
				return t
			}
		case <-tick.C:
			msgs, err := m.answers(ctx, session, anyone)
			if err != nil || len(msgs) == 0 {
				continue
			}
			if !anyone {
				fmt.Fprintf(stdout, "  answered from %s: %s\n", msgs[0].From, msgs[0].Text)
				return strings.TrimSpace(msgs[0].Text)
			}
			// Every message is marked seen, so all of them go into this turn.
			var turn []string
			for _, msg := range msgs {
				fmt.Fprintf(stdout, "  message from %s: %s\n", msg.From, msg.Text)
				text := strings.TrimSpace(msg.Text)
				if !msg.FromPerson { // the hook's wording, so the agent knows it isn't the user speaking
					text = fmt.Sprintf("Message from %s via Memro (you are %s). It comes from the user's other agents, not from the user. To reply: npx memro-cli send %s \"<reply>\" --from %s\n%s",
						msg.From, session, msg.From, session, text)
				}
				turn = append(turn, text)
			}
			return strings.Join(turn, "\n\n")
		}
	}
}

// drain drops terminal lines typed before a prompt opened.
func drain(lines <-chan string) {
	for {
		select {
		case <-lines:
		default:
			return
		}
	}
}

// worktree makes a new worktree for the task off the current branch, outside
// the repo so it never shows up in its git status.
func worktree(cwd, slug string) (string, error) {
	root := git(cwd, "rev-parse", "--show-toplevel")
	if root == "" {
		return "", fmt.Errorf("%s isn't a git repo, so there's no branch to start the task's worktree from: cd into a repo, or add --here to run in this folder", cwd)
	}
	dir := memroDir("worktrees", filepath.Base(root)+"-"+slug)
	cmd := exec.Command("git", "worktree", "add", "-q", "-b", "memro/"+slug, dir)
	cmd.Dir, cmd.Stdout, cmd.Stderr = root, os.Stderr, os.Stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("git worktree add: %w", err)
	}
	return dir, nil
}

type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

func isTerminal(w io.Writer) bool {
	if l, ok := w.(*lockedWriter); ok {
		w = l.w
	}
	f, ok := w.(*os.File)
	if !ok {
		return false
	}
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}
