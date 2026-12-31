// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	bolt "go.etcd.io/bbolt"
	"path/filepath"
	"testing"
)

func TestPersonalJournalRejectsCoordinatorActions(t *testing.T) {
	a := fixture(t)
	id := newID(t)
	enroll := pair(t, a, id)
	for _, op := range []string{"claim", "renew", "release", "active", "check", "memory", "handoff", "shell"} {
		if _, err := a.execute(id.Leaf, request{Action: op, Project: a.project, Enrollment: enroll}); err == nil {
			t.Fatal(op)
		}
	}
}

func TestNotesReplayRestartSiblingsAndTombstone(t *testing.T) {
	a := fixture(t)
	left, right := newID(t), newID(t)
	l, r := pair(t, a, left), pair(t, a, right)
	q := request{Action: "edit", Project: "demo", Enrollment: l, Operation: "one", Note: "note", Text: "left"}
	first, e := a.execute(left.Leaf, q)
	if e != nil || first.Revision != 1 {
		t.Fatal(e)
	}
	duplicate, e := a.execute(left.Leaf, q)
	if e != nil || duplicate.Revision != 1 {
		t.Fatal("duplicate")
	}
	q.Text = "right"
	if _, e = a.execute(left.Leaf, q); e == nil {
		t.Fatal("operation conflict")
	}
	q.Enrollment = r
	second, e := a.execute(right.Leaf, q)
	if e != nil || second.Revision != 2 {
		t.Fatal("sibling")
	}
	q.Operation = "two"
	q.Action = "delete"
	q.Text = ""
	q.Base = 2
	if _, e = a.execute(right.Leaf, q); e != nil {
		t.Fatal(e)
	}
	q.Action = "edit"
	q.Enrollment = l
	q.Base = 1
	q.Text = "late"
	if _, e = a.execute(left.Leaf, q); e != nil {
		t.Fatal(e)
	}
	path := a.store.Path()
	if e = a.store.Close(); e != nil {
		t.Fatal(e)
	}
	if _, e = a.execute(left.Leaf, q); e == nil {
		t.Fatal("storage failure acknowledged")
	}
	db, e := bolt.Open(filepath.Clean(path), 0600, nil)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	a.store = db
	again, e := a.execute(left.Leaf, q)
	if e != nil || again.Revision != 4 {
		t.Fatal("durable retry")
	}
	read := request{Action: "changes", Project: "demo", Enrollment: r}
	data, e := a.execute(right.Leaf, read)
	if e != nil || !data.Complete || len(data.Changes) != 4 {
		t.Fatal(data, e)
	}
	changes := data.Changes
	if changes[0].Base != changes[1].Base || changes[0].Text != "left" || changes[1].Text != "right" || !changes[2].Deleted || !changes[3].Tombstone {
		t.Fatal(changes)
	}
	read.After = 2
	page, e := a.execute(right.Leaf, read)
	if e != nil || len(page.Changes) != 2 || page.Changes[0].Revision != 3 {
		t.Fatal(page, e)
	}
	read.After = 9
	if _, e = a.execute(right.Leaf, read); e == nil {
		t.Fatal("cursor gap")
	}
	other, e := newAuthority("other", db)
	if e != nil {
		t.Fatal(e)
	}
	read = request{Action: "changes", Project: "other", Enrollment: pair(t, other, right)}
	empty, e := other.execute(right.Leaf, read)
	if e != nil || len(empty.Changes) != 0 {
		t.Fatal("project leaked")
	}
}
