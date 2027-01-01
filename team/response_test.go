// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type stalledResponse struct {
	*httptest.ResponseRecorder
	started chan struct{}
	resume  chan struct{}
}

func (w *stalledResponse) Write(body []byte) (int, error) {
	select {
	case <-w.started:
	default:
		close(w.started)
	}
	<-w.resume
	return w.ResponseRecorder.Write(body)
}

// A client has already been authorized and its activity snapshot prepared.
// Backpressure on that response must not prevent a host from revoking it.
func TestRevocationDuringSlowResponse(t *testing.T) {
	g, cert := boardFixture(t, coordinator{})
	device, err := identity("")
	if err != nil {
		t.Fatal(err)
	}
	peer, err := x509.ParseCertificate(device.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	code, err := g.inviteAs("viewer", fingerprint(peer.Raw), "viv")
	if err != nil {
		t.Fatal(err)
	}
	client, err := connect(g.addr, g.project, device, invitation(g.addr, g.project, cert, code))
	if err != nil {
		t.Fatal(err)
	}
	g.mu.Lock()
	for i := 0; i < 128; i++ {
		if err := g.record(nil, "approve", "form"); err != nil {
			g.mu.Unlock()
			t.Fatal(err)
		}
	}
	g.mu.Unlock()
	raw, _ := json.Marshal(operation{Seq: client.seq, Action: "activity"})
	req := httptest.NewRequest("POST", "/v1/"+g.project, bytes.NewReader(raw))
	req.Host = g.addr
	req.TLS = &tls.ConnectionState{PeerCertificates: []*x509.Certificate{peer}}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+client.ticket)
	w := &stalledResponse{httptest.NewRecorder(), make(chan struct{}), make(chan struct{})}
	done := make(chan struct{})
	go func() { defer close(done); g.ServeHTTP(w, req) }()
	defer func() {
		close(w.resume)
		<-done
		if w.Code != http.StatusOK || w.Body.Len() <= 4096 {
			t.Fatalf("expected a large activity snapshot, got HTTP %d, %d bytes", w.Code, w.Body.Len())
		}
	}()
	select {
	case <-w.started:
	case <-done:
		t.Fatal("no response body")
	case <-time.After(3 * time.Second):
		t.Fatal("response did not start")
	}
	revoked := make(chan string, 1)
	go func() {
		got, err := g.revoke("viewer")
		if err != nil {
			revoked <- err.Error()
			return
		}
		revoked <- got
	}()
	select {
	case result := <-revoked:
		if result != "revoked" {
			t.Fatal(result)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("host revocation waited for response write")
	}
	client.seq++
	if _, err := client.send("board", ""); err == nil {
		t.Fatal("revoked client could read again")
	}
}
