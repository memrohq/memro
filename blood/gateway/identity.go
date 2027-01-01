// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/zalando/go-keyring"
)

const service = "co.memro.local-gateway.v1"
const serverName = "memro.local"

var denied = errors.New("gateway request refused")
var unavailable = errors.New("personal journal unavailable")

type vault interface {
	get(string) (string, error)
	set(string, string) error
}
type systemVault struct{}

func (systemVault) get(name string) (string, error) { return keyring.Get(service, name) }
func (systemVault) set(name, value string) error    { return keyring.Set(service, name, value) }

func pin(cert *x509.Certificate) string    { return fmt.Sprintf("%x", sha256.Sum256(cert.Raw)) }
func public(cert *x509.Certificate) string { return base64.RawURLEncoding.EncodeToString(cert.Raw) }
func readPublic(s string) (*x509.Certificate, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, denied
	}
	cert, err := x509.ParseCertificate(raw)
	if err != nil || cert.IsCA || cert.VerifyHostname(serverName) != nil {
		return nil, denied
	}
	return cert, nil
}

// Never use a file fallback or regenerate an inaccessible identity.
func identity(keys vault) (tls.Certificate, error) {
	var pair struct{ Cert, Private []byte }
	value, err := keys.get("device")
	if errors.Is(err, keyring.ErrNotFound) {
		pub, key, e := ed25519.GenerateKey(rand.Reader)
		if e != nil {
			return tls.Certificate{}, e
		}
		now := time.Now()
		tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{serverName}, NotBefore: now.Add(-time.Minute), NotAfter: now.AddDate(1, 0, 0), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth}}
		pair.Cert, e = x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, key)
		if e != nil {
			return tls.Certificate{}, e
		}
		pair.Private, e = x509.MarshalPKCS8PrivateKey(key)
		if e != nil {
			return tls.Certificate{}, e
		}
		encoded, e := json.Marshal(pair)
		if e != nil {
			return tls.Certificate{}, e
		}
		if e = keys.set("device", string(encoded)); e != nil {
			return tls.Certificate{}, e
		}
		value, err = keys.get("device")
	}
	if err != nil || json.Unmarshal([]byte(value), &pair) != nil {
		return tls.Certificate{}, errors.New("OS key store unavailable")
	}
	leaf, err := x509.ParseCertificate(pair.Cert)
	if err != nil {
		return tls.Certificate{}, denied
	}
	secret, err := x509.ParsePKCS8PrivateKey(pair.Private)
	key, ok := secret.(ed25519.PrivateKey)
	if err != nil || !ok || !key.Public().(ed25519.PublicKey).Equal(leaf.PublicKey) || time.Now().After(leaf.NotAfter) {
		return tls.Certificate{}, denied
	}
	return tls.Certificate{Certificate: [][]byte{pair.Cert}, PrivateKey: key, Leaf: leaf}, nil
}

func secure(id tls.Certificate) *tls.Config {
	return &tls.Config{Certificates: []tls.Certificate{id}, MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13, SessionTicketsDisabled: true}
}

func clientTLS(id tls.Certificate, host *x509.Certificate) *tls.Config {
	cfg := secure(id)
	cfg.RootCAs = x509.NewCertPool()
	cfg.RootCAs.AddCert(host)
	cfg.ServerName = serverName
	cfg.VerifyConnection = func(c tls.ConnectionState) error {
		if len(c.PeerCertificates) != 1 || !host.Equal(c.PeerCertificates[0]) {
			return denied
		}
		return nil
	}
	return cfg
}

// Invitations name an already confirmed public certificate. Even the
// pairing route requires proof of that device's private key via mTLS.
func (a *authority) serverTLS(id tls.Certificate) *tls.Config {
	cfg := secure(id)
	cfg.ClientAuth = tls.RequireAndVerifyClientCert
	cfg.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.closed {
			return nil, denied
		}
		c := secure(id)
		c.ClientAuth = tls.RequireAndVerifyClientCert
		c.ClientCAs = x509.NewCertPool()
		for _, p := range a.peers {
			c.ClientCAs.AddCert(p.cert)
		}
		for _, v := range a.invites {
			if a.now().Before(v.until) {
				c.ClientCAs.AddCert(v.cert)
			}
		}
		return c, nil
	}
	return cfg
}
