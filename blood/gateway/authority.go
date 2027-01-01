// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"crypto/rand"
	"crypto/subtle"
	"crypto/x509"
	bolt "go.etcd.io/bbolt"
	"net"
	"regexp"
	"sync"
	"time"
)

var label = regexp.MustCompile("^[a-zA-Z0-9_-]{1,64}$")

type device struct {
	cert       *x509.Certificate
	generation string
}
type invitation struct {
	device
	code     string
	until    time.Time
	attempts int
}
type request struct {
	Action, Project, Enrollment, Code, Operation, Note, Text string
	Base, After                                              uint64
}
type response struct {
	CanShare   bool     `json:",omitempty"`
	Enrollment string   `json:",omitempty"`
	Changes    []change `json:",omitempty"`
	Revision   uint64   `json:",omitempty"`
	Complete   bool     `json:",omitempty"`
}

// One foreground authority per project. Restart invalidates all enrollments
// and invites. A fresh enrollment generation fences requests queued before revoke.
type authority struct {
	mu          sync.Mutex
	project     string
	now         func() time.Time
	peers       map[string]device
	invites     map[string]*invitation
	closed      bool
	connections map[net.Conn]bool
	store       *bolt.DB
}

func newAuthority(project string, db *bolt.DB) (*authority, error) {
	if !label.MatchString(project) || db == nil {
		return nil, denied
	}
	return &authority{project: project, now: time.Now, store: db,
		peers: map[string]device{}, invites: map[string]*invitation{}, connections: map[net.Conn]bool{}}, nil
}

func (a *authority) invite(cert *x509.Certificate, confirmed string) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed || cert == nil || pin(cert) != confirmed {
		return "", denied
	}
	if _, ok := a.peers[confirmed]; ok {
		return "", denied
	}
	v := &invitation{device: device{cert, rand.Text()}, code: rand.Text(), until: a.now().Add(10 * time.Minute), attempts: 5}
	a.invites[confirmed] = v
	return v.code, nil
}

func (a *authority) execute(cert *x509.Certificate, q request) (response, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed || cert == nil || q.Project != a.project {
		return response{}, denied
	}
	key := pin(cert)
	if q.Action == "pair" {
		v := a.invites[key]
		if v == nil {
			return response{}, denied
		}
		v.attempts--
		if v.attempts == 0 || !a.now().Before(v.until) {
			delete(a.invites, key)
		}
		if !a.now().Before(v.until) || subtle.ConstantTimeCompare([]byte(v.code), []byte(q.Code)) != 1 {
			return response{}, denied
		}
		delete(a.invites, key)
		a.peers[key] = v.device
		return response{Enrollment: v.generation, CanShare: true}, nil
	}
	d, ok := a.peers[key]
	if !ok || q.Enrollment != d.generation {
		return response{}, denied
	}
	switch q.Action {
	case "changes", "edit", "delete":
		return a.syncNotes(key, q)
	}
	return response{}, denied
}

func (a *authority) revoke(fingerprint string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.invites, fingerprint)
	delete(a.peers, fingerprint)
	// Include sockets still negotiating. Other enrolled devices can reconnect.
	for conn := range a.connections {
		conn.Close()
	}
}
