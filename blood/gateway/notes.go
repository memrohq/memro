// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"encoding/binary"
	"encoding/json"
	bolt "go.etcd.io/bbolt"
	"strings"
)

// Only explicit personal note operations enter this journal. No endpoint
// can list the local memory database or ingest a client's profile.
type change struct {
	Revision, Base     uint64
	Note, Text         string
	Deleted, Tombstone bool
}
type noteReceipt struct {
	Device, Operation string
	Change            change
}

func validNote(q request) bool {
	return label.MatchString(q.Note) && label.MatchString(q.Operation) && len(q.Text) <= 10000 &&
		((q.Action == "edit" && strings.TrimSpace(q.Text) != "") || (q.Action == "delete" && q.Text == ""))
}

func (a *authority) syncNotes(device string, q request) (response, error) {
	var out response
	if a.store == nil {
		return out, unavailable
	}
	bucket := []byte("notes." + a.project)
	if q.Action == "changes" {
		err := a.store.View(func(tx *bolt.Tx) error {
			b := tx.Bucket(bucket)
			if b == nil {
				if q.After != 0 {
					return denied
				}
				out.Complete = true
				return nil
			}
			if q.After > b.Sequence() {
				return denied
			}
			cursor := b.Cursor()
			for k, v := cursor.Seek(binary.BigEndian.AppendUint64(nil, q.After+1)); k != nil && len(out.Changes) < 64; k, v = cursor.Next() {
				var row noteReceipt
				if json.Unmarshal(v, &row) != nil || row.Change.Revision != q.After+uint64(len(out.Changes))+1 {
					return unavailable
				}
				out.Changes = append(out.Changes, row.Change)
			}
			out.Complete = q.After+uint64(len(out.Changes)) == b.Sequence()
			return nil
		})
		return out, err
	}
	if !validNote(q) {
		return out, denied
	}
	err := a.store.Update(func(tx *bolt.Tx) error {
		b, err := tx.CreateBucketIfNotExists(bucket)
		if err != nil {
			return err
		}
		next := change{Base: q.Base, Note: q.Note, Text: q.Text, Deleted: q.Action == "delete"}
		known := q.Base == 0
		deleted := false
		// Append-only history preserves siblings and tombstones. Never accept
		// a cursor as a base revision for a different note.
		c := b.Cursor()
		for k, v := c.First(); k != nil; k, v = c.Next() {
			var prev noteReceipt
			if json.Unmarshal(v, &prev) != nil {
				return unavailable
			}
			old := prev.Change
			if prev.Operation == q.Operation && prev.Device == device {
				out.Revision = old.Revision
				old.Revision = 0
				old.Tombstone = false
				if old != next {
					return denied
				}
				return nil
			}
			if old.Note == q.Note {
				if old.Revision == q.Base {
					known = true
				}
				if old.Deleted {
					deleted = true
				}
			}
		}
		if !known || (deleted && next.Deleted) {
			return denied
		}
		// A concurrent edit may arrive after the deletion. Keep it for conflict
		// resolution, but return the tombstone bit so it cannot resurrect the note.
		next.Tombstone = deleted || next.Deleted
		seq, e := b.NextSequence()
		if e != nil {
			return e
		}
		next.Revision = seq
		data, e := json.Marshal(noteReceipt{device, q.Operation, next})
		if e != nil {
			return e
		}
		out.Revision = seq
		return b.Put(binary.BigEndian.AppendUint64(nil, seq), data)
	})
	if err != nil {
		return response{}, err
	}
	return out, nil
}
