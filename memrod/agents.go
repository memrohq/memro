// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// The agent CLIs, swapped for fakes in tests.
var (
	claudeBin = "claude"
	codexBin  = "codex"
)

// An agent run, started by a driver: its session as the hooks name it, and how
// to wait for it or stop it.
type agentRun struct {
	session string
	wait    func() error
	stop    func()
}

type driverArgs struct {
	limits
	cwd, task         string
	taskID, attemptID string
	extra             []string
	here              bool
	ask               func(what string) answer // blocks until the user answers
	question          func(text string) string // blocks until the user replies; "" ends the run
	idle              func() string            // nil unless --listen: blocks until the next message; "" ends the run
	out               func(text string, quiet bool)
	cancelPrompts     context.CancelFunc
}

var drivers = map[string]func(context.Context, driverArgs) (*agentRun, error){
	"claude": claude, "claude-code": claude, "codex": codex,
}

// fakeAgent runs an explicitly selected test script without an agent service.
// It is unreachable unless MEMROD_FAKE_AGENT names an executable.
func fakeAgent(ctx context.Context, a driverArgs) (*agentRun, error) {
	script := strings.TrimSpace(os.Getenv("MEMROD_FAKE_AGENT"))
	if script == "" {
		return nil, errors.New("MEMROD_FAKE_AGENT is empty")
	}
	id := uuid()
	cmd := exec.CommandContext(ctx, script)
	cmd.Dir = a.cwd
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	cmd.Env = append(os.Environ(),
		"MEMRO_TASK_ID="+a.taskID,
		"MEMRO_ATTEMPT_ID="+a.attemptID,
		"MEMRO_FAKE_TASK_TEXT="+a.task,
	)
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start fake agent script: %w", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	return &agentRun{
		session: "claude-code:" + id[:8],
		wait:    func() error { return <-done },
		stop: func() {
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
		},
	}, nil
}

// The protocol pipe belongs to the reader. Cmd.Wait must not close it
// before the last error, approval or turn completion has been consumed.
type proc struct {
	stdin         io.WriteCloser
	stdout        *os.File
	mu            sync.Mutex
	stopping      chan struct{}
	stopped       sync.Once
	exit          chan error
	drained       chan struct{}
	controls      chan struct{}
	handlers      sync.WaitGroup
	cancelPrompts context.CancelFunc
	errMu         sync.Mutex
	firstErr      error
}

func start(ctx context.Context, cwd, bin string, args []string, taskContext ...string) (*proc, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cmd := exec.Command(bin, args...)
	cmd.Dir, cmd.Stderr = cwd, os.Stderr
	if len(taskContext) > 0 && taskContext[0] != "" {
		attemptID := ""
		if len(taskContext) > 1 {
			attemptID = taskContext[1]
		}
		cmd.Env = append(os.Environ(), "MEMRO_TASK_ID="+taskContext[0], "MEMRO_ATTEMPT_ID="+attemptID)
	}
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer w.Close()
	cmd.Stdout = w
	stdin, err := cmd.StdinPipe()
	if err != nil {
		r.Close()
		return nil, err
	}
	signal, err := startTree(cmd)
	if err != nil {
		r.Close()
		stdin.Close()
		return nil, fmt.Errorf("start %s: %w", bin, err)
	}
	p := &proc{stdin: stdin, stdout: r, stopping: make(chan struct{}), exit: make(chan error, 1), drained: make(chan struct{})}
	// One owner signals the group. A grandchild can ignore the interrupt,
	// keep stdout open, or outlive the leader, so always sweep after Wait.
	go func() {
		exited := make(chan error, 1)
		go func() { exited <- cmd.Wait() }()
		var err error
		select {
		case err = <-exited:
			signal(true)
			p.exit <- err
			return
		case <-ctx.Done():
		case <-p.stopping:
		}
		signal(false)
		select {
		case err = <-exited:
			signal(true)
		case <-time.After(time.Second):
			signal(true)
			err = <-exited
		}
		var e *exec.ExitError
		if errors.As(err, &e) && e.ExitCode() == -1 {
			err = nil
		}
		p.exit <- err
	}()
	return p, nil
}

func (p *proc) stop() { p.stopped.Do(func() { close(p.stopping) }); p.done() }

func (p *proc) send(v any) {
	b, _ := json.Marshal(v)
	p.mu.Lock()
	defer p.mu.Unlock()
	_, _ = p.stdin.Write(append(b, '\n'))
}

// done closes stdin, which tells the CLI to finish and exit on its own.
func (p *proc) done() { _ = p.stdin.Close() }

// Limit outstanding control handlers too. When full, backpressure reaches
// the provider through its pipe instead of dropping requests.
func (p *proc) control(fn func()) {
	p.controls <- struct{}{}
	p.handlers.Go(func() { defer func() { <-p.controls }(); fn() })
}

func (p *proc) report(err error) {
	p.errMu.Lock()
	defer p.errMu.Unlock()
	fmt.Fprintln(os.Stderr, "memrod:", err)
	if p.firstErr == nil {
		p.firstErr = err
	}
}

func (p *proc) read(a driverArgs, onLine func(map[string]any)) {
	p.cancelPrompts = a.cancelPrompts
	p.controls = make(chan struct{}, a.controls)
	go func() {
		defer close(p.drained)
		defer p.stdout.Close()
		readEvents(p.stdout, a.frameBytes, onLine, func() { a.out(truncated, false) }, p.report)
	}()
}

func (p *proc) wait() error {
	err := <-p.exit
	if p.cancelPrompts != nil {
		p.cancelPrompts()
	}
	<-p.drained
	p.handlers.Wait()
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() > 0 {
		err = fmt.Errorf("agent exited with code %d: %w", exit.ExitCode(), err)
	}
	return errors.Join(err, p.firstErr)
}

// asksUser tells a turn that ends on a question for the user from one that's done.
// shortcut: the last line ends with "?"; a turn that asks in passing and then
// stops ends the run, and the user can start another.
func asksUser(text string) bool {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	return strings.HasSuffix(strings.TrimRight(lines[len(lines)-1], " *_`)"), "?")
}

// Memro's own tools: the user already chose to connect them.
// memroTools are what Memro's MCP server offers that agents use without asking:
// coordination, reading and saving. A project's config can also name a server
// "memro", so the name alone allows nothing; deleting, editing and exporting ask.
var memroTools = map[string]bool{
	"remember": true, "remember_with_context": true, "recall": true, "recall_multi_session": true,
	"get_recent_memories": true, "get_active_context": true, "get_memory_chain": true, "get_timeline": true,
	"get_temporal_stats": true, "search_temporal": true, "find_contradictions": true, "get_system_status": true,
	"get_active_work": true, "pre_action_check": true, "claim_task": true, "heartbeat_task": true,
	"release_task": true, "handoff_task": true, "log_intent": true,
}

func ownTool(name string) bool {
	tool, ok := strings.CutPrefix(name, "mcp__memro__")
	return ok && memroTools[tool]
}

func uuid() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func obj(v any) map[string]any { m, _ := v.(map[string]any); return m }
func str(v any) string         { s, _ := v.(string); return s }

// claude drives Claude Code through `claude -p` with stream-json: permission
// prompts arrive as `can_use_tool` control requests and are answered on stdin.
func claude(ctx context.Context, a driverArgs) (*agentRun, error) {
	id := uuid()
	mode := "acceptEdits" // its own worktree is the agent's to change; anything else still asks
	if a.here {
		mode = "default"
	}
	args := append([]string{"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
		"--permission-prompt-tool", "stdio", "--session-id", id, "--permission-mode", mode}, a.extra...)
	p, err := start(ctx, a.cwd, claudeBin, args, a.taskID, a.attemptID)
	if err != nil {
		return nil, err
	}
	lastText := "" // the turn's latest message, to tell a question from a finished task
	p.read(a, func(m map[string]any) {
		switch m["type"] {
		case "error":
			p.report(fmt.Errorf("claude: %v", m["error"]))
		case "control_request":
			if m["oversized"] == true {
				p.send(map[string]any{"type": "control_response", "response": map[string]any{
					"subtype": "success", "request_id": m["request_id"], "response": map[string]any{"behavior": "deny", "message": "Permission request exceeds MEMROD_FRAME_BYTES."},
				}})
				return
			}
			req := obj(m["request"])
			if req["subtype"] != "can_use_tool" {
				return
			}
			p.control(func() {
				tool, input := str(req["tool_name"]), obj(req["input"])
				ans := answer{allow: true}
				if !ownTool(tool) {
					ans = a.ask(describe(tool, input))
				}
				decision := map[string]any{"behavior": "deny", "message": ans.message}
				if ans.allow {
					decision = map[string]any{"behavior": "allow", "updatedInput": input}
				}
				p.send(map[string]any{"type": "control_response", "response": map[string]any{
					"subtype": "success", "request_id": m["request_id"], "response": decision,
				}})
			})
		case "assistant":
			content, _ := obj(m["message"])["content"].([]any)
			for _, c := range content {
				c := obj(c)
				switch c["type"] {
				case "text":
					if t := strings.TrimSpace(str(c["text"])); t != "" {
						a.out(t, false)
						lastText = t
					}
				case "tool_use":
					a.out("› "+describe(str(c["name"]), obj(c["input"])), true)
				}
			}
		case "result":
			if m["is_error"] == true || strings.HasPrefix(str(m["subtype"]), "error") {
				p.report(fmt.Errorf("claude: %s %v", str(m["result"]), m["errors"]))
				p.done()
				return
			}
			text := lastText
			lastText = ""
			next := func() string { return a.question(text) }
			if !asksUser(text) {
				if a.idle == nil {
					p.done() // Claude Code then exits by itself, running its SessionEnd hooks
					return
				}
				next = a.idle
			}
			p.control(func() {
				if reply := next(); reply != "" {
					p.send(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": reply}})
				} else {
					p.done()
				}
			})
		}
	})
	p.send(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": a.task}})
	return &agentRun{
		session: "claude-code:" + id[:8],
		wait:    p.wait,
		stop:    p.stop,
	}, nil
}

// codex drives Codex through `codex app-server` (JSON-RPC): approvals arrive as
// requests from the server.
func codex(ctx context.Context, a driverArgs) (*agentRun, error) {
	// Its -c options (e.g. -c sandbox_workspace_write.network_access=true) go to the app server.
	p, err := start(ctx, a.cwd, codexBin, append([]string{"app-server"}, a.extra...), a.taskID, a.attemptID)
	if err != nil {
		return nil, err
	}
	var (
		mu       sync.Mutex
		next     int
		pending  = map[int]chan map[string]any{}
		finished = make(chan struct{}) // the task completed, the run was stopped, or Codex exited
		once     sync.Once
		thread   string // set under mu once thread/start answers
		lastText string // the turn's latest message, read only by the reader
		rpc      func(method string, params any) (map[string]any, error)
	)
	finish := func() { once.Do(func() { close(finished) }) }
	reply := func(id any, result any) { p.send(map[string]any{"jsonrpc": "2.0", "id": id, "result": result}) }
	exited := make(chan error, 1)
	p.read(a, func(m map[string]any) {
		method := str(m["method"])
		if id, ok := m["id"].(float64); ok && method == "" {
			mu.Lock()
			ch := pending[int(id)]
			delete(pending, int(id))
			mu.Unlock()
			if ch != nil {
				ch <- m
			}
			return
		}
		q := obj(m["params"])
		if m["id"] != nil { // a request from Codex
			if m["oversized"] == true {
				p.send(map[string]any{"jsonrpc": "2.0", "id": m["id"], "error": map[string]any{"code": -32600, "message": "Permission request exceeds MEMROD_FRAME_BYTES."}})
				return
			}
			p.control(func() {
				switch method {
				case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
					what := describe("Edit", map[string]any{"path": cmp(str(q["reason"]), "files")})
					if strings.Contains(method, "command") {
						what = describe("Bash", map[string]any{"command": cmp(str(q["command"]), str(q["reason"]))})
					}
					decision := "decline"
					if a.ask(what).allow {
						decision = "accept"
					}
					reply(m["id"], map[string]any{"decision": decision})
				case "mcpServer/elicitation/request":
					ans := answer{allow: true}
					if q["serverName"] != "memro" || !memroTools[str(obj(q["_meta"])["tool_name"])] {
						ans = a.ask(describe("MCP "+str(q["serverName"]), map[string]any{"command": cmp(str(obj(q["_meta"])["tool_name"]), str(q["message"]))}))
					}
					if ans.allow {
						reply(m["id"], map[string]any{"action": "accept", "content": map[string]any{}})
					} else {
						reply(m["id"], map[string]any{"action": "decline", "content": nil})
					}
				default:
					// shortcut: extra sandbox permissions and questions for the user are
					// refused; answer them once the apps have a way to show them.
					p.send(map[string]any{"jsonrpc": "2.0", "id": m["id"], "error": map[string]any{"code": -32601, "message": "memrod doesn't answer " + method}})
				}
			})
			return
		}
		switch method {
		case "error":
			p.report(fmt.Errorf("codex: %v", q["error"]))
		case "item/completed":
			item := obj(q["item"])
			switch item["type"] {
			case "agentMessage":
				if t := strings.TrimSpace(str(item["text"])); t != "" {
					a.out(t, false)
					lastText = t
				}
			case "commandExecution":
				a.out("› "+describe("Bash", map[string]any{"command": item["command"]}), true)
			}
		case "turn/completed":
			if turn := obj(q["turn"]); turn["status"] == "failed" || turn["error"] != nil {
				p.report(fmt.Errorf("codex turn failed: %v", turn["error"]))
				finish()
				return
			}
			text := lastText
			lastText = ""
			next := func() string { return a.question(text) }
			if !asksUser(text) {
				if a.idle == nil {
					finish()
					return
				}
				next = a.idle
			}
			p.control(func() {
				reply := next()
				mu.Lock()
				id := thread
				mu.Unlock()
				if reply == "" {
					finish()
					return
				}
				if _, err := rpc("turn/start", map[string]any{"threadId": id, "input": []any{map[string]any{"type": "text", "text": reply}}}); err != nil {
					p.report(err)
					finish()
				}
			})
		}
	})
	go func() { exited <- p.wait(); finish() }()
	rpc = func(method string, params any) (map[string]any, error) {
		mu.Lock()
		next++
		id, ch := next, make(chan map[string]any, 1)
		pending[id] = ch
		mu.Unlock()
		p.send(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		select {
		case m := <-ch:
			if e := obj(m["error"]); e != nil {
				return nil, fmt.Errorf("codex %s: %s", method, str(e["message"]))
			}
			return obj(m["result"]), nil
		case <-finished:
			return nil, errors.New("codex exited before answering " + method)
		case <-p.drained:
			return nil, errors.New("codex closed stdout before answering " + method)
		}
	}
	sandbox := "workspace-write"
	if a.here {
		sandbox = "read-only"
	}
	threadID, err := func() (string, error) {
		if _, err := rpc("initialize", map[string]any{"clientInfo": map[string]any{"name": "memrod", "version": "1"}}); err != nil {
			return "", err
		}
		p.send(map[string]any{"jsonrpc": "2.0", "method": "initialized"})
		t, err := rpc("thread/start", map[string]any{"cwd": a.cwd, "approvalPolicy": "on-request", "sandbox": sandbox})
		if err != nil {
			return "", err
		}
		id := cmp(str(obj(t["thread"])["id"]), str(t["threadId"]))
		if len(id) < 8 {
			return "", fmt.Errorf("codex thread/start: no thread id in %v", t)
		}
		mu.Lock()
		thread = id
		mu.Unlock()
		_, err = rpc("turn/start", map[string]any{"threadId": id, "input": []any{map[string]any{"type": "text", "text": a.task}}})
		return id, err
	}()
	stop := p.stop
	if err != nil {
		stop()
		return nil, errors.Join(err, <-exited)
	}
	return &agentRun{
		session: "codex:" + threadID[:8],
		wait: func() error {
			<-finished
			// The app server keeps running after a turn; stop it once the task is done.
			stop()
			return <-exited
		},
		stop: stop,
	}, nil
}
