// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"time"
)

var pairNotSaved = errors.New("pairing not saved")

// Keys exist only for the lifetime of this terminal session.
func identity(host string) (tls.Certificate, error) {
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	t := &x509.Certificate{NotBefore: now.Add(-time.Minute), NotAfter: now.Add(24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	if host != "" {
		t.IPAddresses = []net.IP{net.ParseIP(host)}
		t.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	}
	der, err := x509.CreateCertificate(rand.Reader, t, t, pub, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}

func (g *gateway) serveOn(l net.Listener, cert tls.Certificate) *http.Server {
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{cert}, ClientAuth: tls.RequireAnyClientCert, VerifyConnection: g.verify, SessionTicketsDisabled: true}
	s := &http.Server{Handler: g, ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 6 * time.Second, MaxHeaderBytes: 4096, ErrorLog: log.New(io.Discard, "", 0)}
	s.SetKeepAlivesEnabled(false)
	go func() {
		s.Serve(tls.NewListener(l, cfg))
		g.mu.Lock()
		g.closed = true
		g.mu.Unlock()
	}()
	return s
}

type client struct {
	http        *http.Client
	url, ticket string
	seq         uint64
}

var denied = errors.New("no confirmed grant — stop editing and pair again")

func invitation(addr, project string, cert tls.Certificate, code string) string {
	return strings.Join([]string{addr, project, base64.RawURLEncoding.EncodeToString(cert.Certificate[0]), code}, "/")
}
func connect(addr, project string, device tls.Certificate, invite string) (*client, error) {
	fields := strings.Split(invite, "/")
	if len(fields) != 4 || fields[0] != addr || fields[1] != project || len(fields[3]) != 64 {
		return nil, denied
	}
	der, err := base64.RawURLEncoding.DecodeString(fields[2])
	if err != nil {
		return nil, denied
	}
	pin, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, denied
	}
	roots := x509.NewCertPool()
	roots.AddCert(pin)
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, RootCAs: roots, Certificates: []tls.Certificate{device}, VerifyConnection: func(s tls.ConnectionState) error {
		if len(s.PeerCertificates) != 1 || !bytes.Equal(s.PeerCertificates[0].Raw, der) {
			return denied
		}
		return nil
	}}
	tr := &http.Transport{TLSClientConfig: cfg, DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 4096}
	c := &client{http: &http.Client{Timeout: 7 * time.Second, Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, url: "https://" + addr + "/v1/" + project, ticket: fields[3]}
	out, err := c.send("pair", "")
	if errors.Is(err, pairNotSaved) {
		return nil, err
	}
	if err != nil || out.Result != "paired" || len(out.Ticket) != 64 {
		return nil, denied
	}
	c.ticket = out.Ticket
	return c, nil
}
func (c *client) send(action, path string) (reply, error) {
	return c.request(operation{Action: action, Path: path})
}
func (c *client) request(op operation) (reply, error) {
	op.Seq = c.seq
	data, _ := json.Marshal(op)
	c.seq++
	req, err := http.NewRequest("POST", c.url, bytes.NewReader(data))
	if err != nil {
		return reply{}, denied
	}
	req.Header.Set("Authorization", "Bearer "+c.ticket)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return reply{}, denied
	}
	defer res.Body.Close()
	var out reply
	raw, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err == nil && op.Action == "pair" && res.StatusCode == http.StatusServiceUnavailable && string(raw) == pairNotSaved.Error()+"\n" {
		return reply{}, pairNotSaved
	}
	if err != nil || res.StatusCode != 200 || len(raw) >= 1<<20 || json.Unmarshal(raw, &out) != nil || out.Result == "" {
		return reply{}, denied
	}
	if out.Result == "granted" || out.Result == "held" {
		if len(out.Claims) != 1 || !validPath(out.Claims[0].Path) || ((op.Action != "start" && op.Action != "renew") && out.Claims[0].Path != op.Path) || !out.Claims[0].Until.After(time.Now()) {
			return reply{}, denied
		}
	}
	return out, nil
}
