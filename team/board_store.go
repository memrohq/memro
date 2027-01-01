// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"time"
)

type progress struct {
	Owner           string
	Revision        uint64
	Stage, Evidence string
}
type event struct {
	At                           time.Time
	Person, Device, Action, Task string
}
type boardState struct {
	Plan      plan
	Rows      map[string]progress
	History   []event
	Suspended map[string]bool
}
type reservation struct {
	device *member
	until  time.Time
}
type workboard struct {
	boardState
	running map[string]reservation // never restore permission to edit
	persist func(boardState) error
	failed  bool
}

func newBoard(p plan) *workboard {
	b := &workboard{boardState: boardState{Plan: p, Suspended: map[string]bool{}, Rows: map[string]progress{}}, running: map[string]reservation{}}
	for _, t := range p.Tasks {
		b.Rows[t.ID] = progress{Owner: t.Owner, Revision: 1, Stage: "ready"}
	}
	return b
}

func readJSON(name string, target any) error {
	f, err := os.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return errors.New("expected a regular JSON file under 1 MiB")
	}
	data, err := io.ReadAll(io.LimitReader(f, 1<<20+1))
	if err != nil || len(data) > 1<<20 {
		return errors.New("cannot read board file")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(target); err != nil {
		return err
	}
	if dec.Decode(new(any)) != io.EOF {
		return errors.New("unexpected trailing data")
	}
	return nil
}

// Only failures before attempting the rename prove the old file is intact.
// Treat rename, directory sync and unknown storage errors as indeterminate.
type beforeReplace struct{ error }

func (e beforeReplace) Unwrap() error { return e.error }

func saveState(name string, s boardState) error {
	dir := filepath.Dir(name)
	f, err := os.CreateTemp(dir, ".tickets-*")
	if err != nil {
		return beforeReplace{err}
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(s)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return beforeReplace{err}
	}
	if err := os.Rename(f.Name(), name); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		parent, err := os.Open(dir)
		if err != nil {
			return err
		}
		defer parent.Close()
		return parent.Sync()
	}
	return nil
}

func readPlan(file string) (plan, error) {
	var p plan
	if err := readJSON(file, &p); err != nil {
		return plan{}, err
	}
	return p, p.validate()
}

func acquireBoardLock(lock string) (func(), error) {
	// Older hosts use a directory. It may belong to a live host, so never
	// replace it. Keep a stable lock file across clean and unclean exits:
	// unlinking it would let another process lock a different inode.
	if info, err := os.Lstat(lock); err == nil {
		if info.IsDir() {
			return nil, fmt.Errorf("board lock: %s is a legacy lock directory; check for a running host before removing it", lock)
		}
		if !info.Mode().IsRegular() || info.Size() != 0 {
			return nil, errors.New("board lock: expected an empty regular file")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("board lock: %w", err)
	}
	handle, err := lockBoardFile(lock)
	if err != nil {
		return nil, fmt.Errorf("board lock: cannot acquire exclusive access: %w", err)
	}
	if info, err := handle.Stat(); err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		handle.Close()
		return nil, errors.New("board lock: expected an empty regular file")
	}
	return func() { handle.Close() }, nil
}

// One trusted writer per plan file. Keep device keys, certificates, invitations
// and live leases entirely out of the checkpoint.
func openBoard(file, project string) (*workboard, func(), error) {
	p, err := readPlan(file)
	if err != nil {
		return nil, nil, err
	}
	if p.Project != project {
		return nil, nil, errors.New("wrong project for plan")
	}
	closeBoard, err := acquireBoardLock(file + ".lock")
	if err != nil {
		return nil, nil, err
	}
	b := newBoard(p)
	name := file + ".state"
	b.persist = func(s boardState) error { return saveState(name, s) }
	var saved boardState
	err = readJSON(name, &saved)
	if errors.Is(err, os.ErrNotExist) {
		err = b.persist(b.boardState)
	} else if err == nil {
		err = b.restore(saved)
	}
	if err != nil {
		closeBoard()
		return nil, nil, err
	}
	return b, closeBoard, nil
}
func (b *workboard) restore(s boardState) error {
	invalid := errors.New("checkpoint is invalid or belongs to a different plan")
	if s.Suspended == nil || !reflect.DeepEqual(s.Plan, b.Plan) || len(s.Rows) != len(b.Rows) || len(s.History) > 256 {
		return invalid
	}
	for name := range s.Suspended {
		if b.Plan.People[name] == "" {
			return invalid
		}
	}
	for _, task := range b.Plan.Tasks {
		r := s.Rows[task.ID]
		if r.Revision == 0 || b.Plan.People[r.Owner] != "worker" {
			return invalid
		}
		switch r.Stage {
		case "ready":
			if r.Evidence != "" {
				return invalid
			}
		case "review", "done":
			if !proofLabel.MatchString(r.Evidence) {
				return invalid
			}
			for _, id := range task.After {
				if s.Rows[id].Stage != "done" {
					return invalid
				}
			}
		default:
			return invalid
		}
	}
	for _, e := range s.History {
		if !plain(e.Person, 32) || !plain(e.Device, 32) || !plain(e.Action, 96) || e.Task != "" && !plain(e.Task, 32) {
			return invalid
		}
	}
	b.boardState = s
	return nil
}

func writeNew(name string, write func(io.Writer) error) error {
	f, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	err = write(f)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(name)
	}
	return err
}

func planCLI(args []string) error {
	f := flag.NewFlagSet("plan", flag.ContinueOnError)
	goal := f.String("goal", "", "goal or semicolon-separated outcomes")
	project := f.String("project", "", "shared project")
	names := f.String("owners", "", "comma-separated member names")
	out := f.String("out", "", "new private JSON plan")
	if err := f.Parse(args); err != nil {
		return err
	}
	if f.NArg() != 0 || *out == "" {
		return errors.New("plan needs --goal, --project, --owners and --out")
	}
	p, err := propose(*project, *goal, *names)
	if err != nil {
		return err
	}
	if err = writeNew(*out, func(w io.Writer) error {
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		return enc.Encode(p)
	}); err != nil {
		return err
	}
	fmt.Println("Draft only. Edit paths, owners and checks, then run memro-team preview PLAN.")
	return nil
}
func preview(args []string) error {
	if len(args) != 1 && (len(args) != 3 || args[1] != "--html") {
		return errors.New("preview PLAN [--html NEW_FILE]")
	}
	p, err := readPlan(args[0])
	if err != nil {
		return err
	}
	g := gateway{project: p.Project, board: newBoard(p), now: time.Now}
	if len(args) == 3 {
		return g.export(args[2])
	}
	fmt.Println(g.view("board"))
	fmt.Println(g.view("coverage"))
	return nil
}
func (g *gateway) export(file string) error {
	if !strings.HasSuffix(file, ".html") {
		return errors.New("choose a new .html file")
	}
	g.mu.Lock()
	if g.board == nil || g.board.failed {
		g.mu.Unlock()
		return unavailable
	}
	s := g.snapshot()
	g.mu.Unlock()
	return writeNew(file, func(w io.Writer) error { return renderHTML(w, s) })
}
