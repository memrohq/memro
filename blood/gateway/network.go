// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"time"
)

func privateEndpoint(value string) (netip.AddrPort, error) {
	ap, err := netip.ParseAddrPort(value)
	if err != nil || !ap.Addr().IsPrivate() || ap.Addr().Is4In6() || ap.Addr().Zone() != "" || ap.Port() < 1024 || ap.Port() == 47817 {
		return netip.AddrPort{}, denied
	}
	return ap, nil
}

func assigned(name string, addr netip.Addr) bool {
	nic, err := net.InterfaceByName(name)
	if err != nil || nic.Flags&net.FlagUp == 0 {
		return false
	}
	list, err := nic.Addrs()
	if err != nil {
		return false
	}
	for _, v := range list {
		prefix, err := netip.ParsePrefix(v.String())
		if err == nil && prefix.Addr() == addr {
			return true
		}
	}
	return false
}

func bind(iface, address string, present func(string, netip.Addr) bool, listen func(string, *net.TCPAddr) (*net.TCPListener, error)) (net.Listener, error) {
	ap, err := privateEndpoint(address)
	if err != nil || iface == "" || !present(iface, ap.Addr()) {
		return nil, denied
	}
	return listen("tcp", net.TCPAddrFromAddrPort(ap))
}

const maxRequestBytes = 64 << 10

func decode(r io.Reader, v any) error {
	d := json.NewDecoder(r)
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		return denied
	}
	return nil
}

func (a *authority) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost || r.RequestURI != "/v1/op" || r.TLS == nil || len(r.TLS.VerifiedChains) == 0 || len(r.TLS.PeerCertificates) != 1 {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	var q request
	if decode(http.MaxBytesReader(w, r.Body, maxRequestBytes), &q) != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	res, err := a.execute(r.TLS.PeerCertificates[0], q)
	if err != nil {
		if errors.Is(err, denied) {
			w.WriteHeader(http.StatusForbidden)
		} else {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(res)
}

// No redirect, environment proxy, discovery, or persistent transport.
func post(client *http.Client, url string, q any, out any) error {
	data, err := json.Marshal(q)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return denied
	}
	return decode(io.LimitReader(res.Body, 4<<20), out)
}

func direct(cfg *tls.Config) *http.Client {
	return &http.Client{Transport: &http.Transport{TLSClientConfig: cfg, DisableKeepAlives: true},
		Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func remote(id tls.Certificate, host *x509.Certificate, addr string, q request) (response, error) {
	var out response
	err := post(direct(clientTLS(id, host)), "https://"+addr+"/v1/op", q, &out)
	return out, err
}

func (a *authority) serve(ctx context.Context, ln net.Listener, id tls.Certificate, present func() bool, interval time.Duration) error {
	server := &http.Server{Handler: a, TLSConfig: a.serverTLS(id), ReadTimeout: 8 * time.Second, WriteTimeout: 10 * time.Second, MaxHeaderBytes: 8192,
		ConnState: func(c net.Conn, state http.ConnState) {
			a.mu.Lock()
			defer a.mu.Unlock()
			switch state {
			case http.StateNew:
				if a.closed {
					c.Close()
				} else {
					a.connections[c] = true
				}
			case http.StateClosed, http.StateHijacked:
				delete(a.connections, c)
			}
		}}
	server.SetKeepAlivesEnabled(false)
	done := make(chan error, 1)
	go func() { done <- server.Serve(tls.NewListener(ln, server.TLSConfig)) }()
	tick := time.NewTicker(interval)
	defer tick.Stop()
	defer func() {
		a.mu.Lock()
		a.closed = true
		clear(a.invites)
		clear(a.peers)
		a.mu.Unlock()
		server.Close()
		ln.Close()
	}()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
			if !present() {
				return unavailable
			}
		case err := <-done:
			return err
		}
	}
}
