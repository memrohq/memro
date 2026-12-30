// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Each memrod run is a separate process. Serialize admissions, not agent
// lifetimes. A locked ticket lives exactly as long as its supervisor, even
// across a crash or reboot. There is no task payload to replay.
type scheduler struct {
	limits
	dir    string
	sample func() (resources, error)
	retry  time.Duration
}

var hostResources = sampleHost

func localScheduler(l limits) scheduler {
	s := scheduler{l, memroDir("memrod"), hostResources, time.Second}
	if os.Getenv("MEMROD_FAKE_AGENT") != "" {
		// Test adapters must not queue behind host load. Keep this opt-in scoped
		// to the explicit fake process adapter; real agents use sampled capacity.
		s.sample = func() (resources, error) { return resources{freeMiB: 1 << 40, cores: 1 << 20}, nil }
	}
	return s
}

type resources struct {
	freeMiB     int64
	load, cores float64
}

type estimate struct {
	MiB int64
	CPU float64
}

type ticket struct {
	Limit   int
	Need    estimate
	ID      string
	Adapter string
	Active  bool
}

type snapshot struct {
	resources
	limit, active int
	queue         []ticket
	reserved      estimate
}

func (s snapshot) reason(t ticket) string {
	if s.active >= s.limit {
		return "waiting for capacity"
	}
	need := t.Need
	if s.freeMiB < s.reserved.MiB+need.MiB {
		return "waiting for memory"
	}
	if s.load+s.reserved.CPU+need.CPU > s.cores {
		return "waiting for CPU"
	}
	if len(s.queue) > 0 && s.queue[0].ID != t.ID {
		return "waiting for capacity (queued behind " + s.queue[0].ID + ")"
	}
	return ""
}

func (s snapshot) print(w io.Writer) {
	fmt.Fprintf(w, "memrod: %d active (limit %d), %d queued, %d MiB free memory, CPU load %.2f / %.0f cores\n", s.active, s.limit, len(s.queue), s.freeMiB, s.load, s.cores)
	for _, t := range s.queue {
		fmt.Fprintf(w, "  %s %s: %s\n", t.ID, t.Adapter, cmp(s.reason(t), "ready to start"))
	}
}

func (s scheduler) locked(fn func() error) error {
	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(s.dir, "queue.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := lockFile(f, true); err != nil {
		return err
	}
	return fn()
}

// Keep each launch's estimates and cap with its ticket. A second shell
// with a higher cap cannot bypass a running supervisor's lower limit.
func (s scheduler) inspect() (snapshot, error) {
	var v snapshot
	entries, err := os.ReadDir(s.dir) // sorted by ticket creation time
	if err != nil {
		return v, err
	}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".ticket") {
			continue
		}
		path := filepath.Join(s.dir, e.Name())
		f, err := os.OpenFile(path, os.O_RDWR, 0)
		if err != nil {
			return v, err
		}
		stale, err := lockFile(f, false)
		var t ticket
		if err == nil && !stale {
			err = json.NewDecoder(f).Decode(&t)
		}
		f.Close()
		if err != nil {
			return v, err
		}
		if stale {
			if err := os.Remove(path); err != nil {
				return v, err
			}
			continue
		}
		if v.limit == 0 || t.Limit < v.limit {
			v.limit = t.Limit
		}
		if t.Active {
			v.active++
			need := t.Need
			v.reserved.MiB += need.MiB
			v.reserved.CPU += need.CPU
		} else {
			v.queue = append(v.queue, t)
		}
	}
	if v.limit == 0 {
		v.limit = s.agents
	}
	v.resources, err = s.sample()
	return v, err
}

func (s scheduler) status(w io.Writer) error {
	var v snapshot
	err := s.locked(func() error {
		var err error
		v, err = s.inspect()
		return err
	})
	if err == nil {
		v.print(w)
	}
	return err
}

func (s scheduler) acquire(ctx context.Context, adapter string, w io.Writer) (func(string), error) {
	t := ticket{ID: uuid()[:8], Adapter: adapter, Limit: s.agents, Need: s.need(adapter)}
	var f *os.File
	release := func(event string) {
		if f == nil {
			return
		}
		defer f.Close()
		err := s.locked(func() error {
			f.Close()
			if err := os.Remove(f.Name()); err != nil {
				return err
			}
			return s.logEvent(t, event)
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "memrod: release:", err)
		}
	}
	last := ""
	for {
		var reason string
		err := s.locked(func() error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if f == nil {
				path := filepath.Join(s.dir, fmt.Sprintf("%020d-%s.ticket", time.Now().UnixNano(), t.ID))
				var err error
				f, err = os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
				if err != nil {
					return err
				}
				if _, err = lockFile(f, true); err != nil {
					return err
				}
				if err = json.NewEncoder(f).Encode(t); err != nil {
					return err
				}
			}
			v, err := s.inspect()
			if err != nil {
				return err
			}
			reason = v.reason(t)
			if reason != "" {
				if reason != last {
					return s.logEvent(t, reason)
				}
				return nil
			}
			t.Active = true
			if _, err = f.Seek(0, io.SeekStart); err != nil {
				return err
			}
			if err = json.NewEncoder(f).Encode(t); err != nil {
				return err
			}
			return s.logEvent(t, "admitted")
		})
		if err != nil {
			release("failed")
			return nil, err
		}
		if reason == "" {
			return release, nil
		}
		if reason != last {
			fmt.Fprintf(w, "memrod: %s %s: %s\n", t.ID, adapter, reason)
			last = reason
		}
		select {
		case <-ctx.Done():
			release("cancelled")
			return nil, ctx.Err()
		case <-time.After(s.retry):
		}
	}
}
