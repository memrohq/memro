// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// memrod is Memro's agent runtime: it starts the agent CLIs people already use
// (Claude Code, Codex) on a task and routes their permission prompts to the
// Memro apps (ADR 0039). `npx memro-cli run` hands its arguments to it.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
)

const usage = `memrod — Memro's agent runtime

Usage
  memrod status
      Show active and queued agents, wait reasons, free memory and CPU load.
      Set MEMROD_MAX_AGENTS to change the shared limit (default 4).
  memrod run <claude|codex> "<task>" [--here] [--listen] [-- <agent flags>]
      Start the agent on the task in a new git worktree. Its permission prompts
      go to your phone and desktop; answer yes, no, or with an instruction,
      from the Memro apps, with npx memro-cli send, or here.
      --here   run in this checkout instead of a new worktree
      --listen when the task is done, stay idle: the next message sent to this
               session (npx memro-cli send, from any machine) starts a new turn
      --       pass the rest to the agent (e.g. -- --model haiku)
  memrod dispatch [--once]
      Coordinate ready Memro tasks on this machine; task runs still use the
      shared Phase 1 queue and resource admission limits.
`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	if len(os.Args) == 2 && os.Args[1] == "board" {
		var m *memro
		if m, err = loadConfig(); err == nil {
			err = runBoard(ctx, m, os.Stdout)
		}
	} else if len(os.Args) == 2 && os.Args[1] == "status" {
		var l limits
		if l, err = readLimits(); err == nil {
			err = localScheduler(l).status(os.Stdout)
		}
	} else if len(os.Args) >= 2 && os.Args[1] == "dispatch" {
		once := len(os.Args) == 3 && os.Args[2] == "--once"
		if len(os.Args) > 3 || (len(os.Args) == 3 && !once) {
			err = fmt.Errorf("usage: memrod dispatch [--once]")
		} else {
			var m *memro
			m, err = loadConfig()
			if err == nil {
				var cwd string
				cwd, err = os.Getwd()
				if err == nil {
					var machine string
					machine, err = os.Hostname()
					if err == nil {
						machine = cmp(strings.TrimSpace(os.Getenv("MEMROD_MACHINE")), machine)
						err = (taskCoordinator{m: m, machine: machine}).dispatch(ctx, cwd, os.Stdout, once)
					}
				}
			}
		}
	} else {
		var o runOptions
		o, err = parseArgs(os.Args[1:])
		if err == nil {
			var terminal io.Reader
			if isTerminal(os.Stdin) { // answer prompts here too
				terminal = os.Stdin
			}
			err = run(ctx, o, terminal, os.Stdout)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "memrod:", err)
		os.Exit(1)
	}
}

func parseArgs(args []string) (runOptions, error) {
	if len(args) == 0 || args[0] != "run" {
		return runOptions{}, fmt.Errorf("unknown command\n\n%s", usage)
	}
	var o runOptions
	var words []string
	for i := 1; i < len(args); i++ {
		switch a := args[i]; {
		case a == "--":
			o.extra = slices.Clone(args[i+1:])
			i = len(args)
		case a == "--here":
			o.here = true
		case a == "--listen":
			o.listen = true
		case o.agent == "":
			o.agent = a
		default:
			words = append(words, a)
		}
	}
	o.task = strings.Join(words, " ")
	if drivers[o.agent] == nil || o.task == "" {
		return o, fmt.Errorf("%s", usage)
	}
	return o, nil
}
