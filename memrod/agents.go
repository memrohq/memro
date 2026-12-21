package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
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
	cwd, task string
	extra     []string
	here      bool
	ask       func(what string) answer // blocks until the user answers
	question  func(text string) string // blocks until the user replies; "" ends the run
	idle      func() string            // nil unless --listen: blocks until the next message; "" ends the run
	out       func(text string, quiet bool)
}

var drivers = map[string]func(context.Context, driverArgs) (*agentRun, error){
	"claude": claude, "claude-code": claude, "codex": codex,
}

// proc is an agent CLI that speaks JSON lines on stdin and stdout.
type proc struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.Reader
	mu     sync.Mutex
}

// start runs an agent CLI; ctx ending interrupts it.
func start(ctx context.Context, cwd, bin string, args []string) (*proc, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = cwd
	cmd.Stderr = os.Stderr
	cmd.Cancel = func() error { return interrupt(cmd.Process) }
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start %s: %w", bin, err)
	}
	return &proc{cmd: cmd, stdin: stdin, stdout: stdout}, nil
}

func (p *proc) send(v any) {
	b, _ := json.Marshal(v)
	p.mu.Lock()
	defer p.mu.Unlock()
	_, _ = p.stdin.Write(append(b, '\n'))
}

// interrupt asks the agent to stop. Windows has no interrupt signal for
// another process, so there it is killed (Ctrl-C in the console still reaches
// it first and lets it end its session cleanly).
func interrupt(p *os.Process) error {
	if runtime.GOOS == "windows" {
		return p.Kill()
	}
	return p.Signal(os.Interrupt)
}

// done closes stdin, which tells the CLI to finish and exit on its own.
func (p *proc) done() { _ = p.stdin.Close() }

// read calls onLine for each JSON line the CLI prints, until it exits.
func (p *proc) read(onLine func(map[string]any)) {
	go func() {
		r := bufio.NewReaderSize(p.stdout, 1<<20)
		for {
			line, err := r.ReadBytes('\n') // lines can be megabytes (file contents)
			var m map[string]any
			if json.Unmarshal(line, &m) == nil {
				onLine(m)
			}
			if err != nil {
				return
			}
		}
	}()
}

// wait returns once the CLI exits, with its exit code as the error if it failed.
func (p *proc) wait() error {
	var exit *exec.ExitError
	if err := p.cmd.Wait(); errors.As(err, &exit) && exit.ExitCode() > 0 {
		return fmt.Errorf("agent exited with code %d", exit.ExitCode())
	}
	return nil
}

// asksUser tells a turn that ends on a question for the user from one that's done.
// shortcut: the last line ends with "?"; a turn that asks in passing and then
// stops ends the run, and the user can start another.
func asksUser(text string) bool {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	return strings.HasSuffix(strings.TrimRight(lines[len(lines)-1], " *_`)"), "?")
}

// Memro's own tools: the user already chose to connect them.
func ownTool(name string) bool { return strings.HasPrefix(name, "mcp__memro__") }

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
	p, err := start(ctx, a.cwd, claudeBin, args)
	if err != nil {
		return nil, err
	}
	lastText := "" // the turn's latest message, to tell a question from a finished task
	p.read(func(m map[string]any) {
		switch m["type"] {
		case "control_request":
			req := obj(m["request"])
			if req["subtype"] != "can_use_tool" {
				return
			}
			go func() {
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
			}()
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
			go func() {
				if reply := next(); reply != "" {
					p.send(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": reply}})
				} else {
					p.done()
				}
			}()
		}
	})
	p.send(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": a.task}})
	return &agentRun{
		session: "claude-code:" + id[:8],
		wait:    p.wait,
		stop:    func() { _ = interrupt(p.cmd.Process) },
	}, nil
}

// codex drives Codex through `codex app-server` (JSON-RPC): approvals arrive as
// requests from the server.
func codex(ctx context.Context, a driverArgs) (*agentRun, error) {
	// Its -c options (e.g. -c sandbox_workspace_write.network_access=true) go to the app server.
	args := append(append([]string{"app-server"}, codexWorktreeArgs(a.cwd)...), a.extra...)
	p, err := start(ctx, a.cwd, codexBin, args)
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
	p.read(func(m map[string]any) {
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
			go func() {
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
					if q["serverName"] != "memro" {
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
			}()
			return
		}
		switch method {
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
			go func() {
				reply := next()
				mu.Lock()
				id := thread
				mu.Unlock()
				if reply == "" {
					finish()
					return
				}
				if _, err := rpc("turn/start", map[string]any{"threadId": id, "input": []any{map[string]any{"type": "text", "text": reply}}}); err != nil {
					finish()
				}
			}()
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
	stop := func() { p.done(); _ = interrupt(p.cmd.Process) }
	if err != nil {
		stop()
		<-exited
		return nil, err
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

// codexWorktreeArgs lets Codex's workspace-write sandbox write the repo's
// shared git folder when it runs in a worktree: commits write objects, refs
// and .git/worktrees/<name> there, outside the worktree, and without it every
// commit and landing fails (the first real Claude + Codex run, 2026-12-22).
func codexWorktreeArgs(cwd string) []string {
	common := git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")
	top := git(cwd, "rev-parse", "--show-toplevel")
	if common == "" || top == "" || strings.HasPrefix(filepath.Clean(common), filepath.Clean(top)+string(filepath.Separator)) {
		return nil // not a repo, or the main checkout: its .git is already inside the workspace
	}
	return []string{"-c", fmt.Sprintf("sandbox_workspace_write.writable_roots=[%q]", filepath.ToSlash(common))}
}
