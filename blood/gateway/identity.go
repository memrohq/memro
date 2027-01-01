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
	"os"
	"os/user"
	"path/filepath"
	"time"

	"github.com/zalando/go-keyring"
	bolt "go.etcd.io/bbolt"
)

const service = "co.memro.local-gateway.v1"
const serverName = "memro.local"

var denied = errors.New("gateway request refused")
var unavailable = errors.New("personal journal unavailable")

type vault interface {
	lockIdentity() (unlock func(), err error)
	get(string) (string, error)
	set(string, string) error
}
type systemVault struct{}

func (systemVault) get(name string) (string, error) { return keyring.Get(service, name) }
func (systemVault) set(name, value string) error    { return keyring.Set(service, name, value) }

// The OS key store is per user, independent of the project, working
// directory and MEMRO_GATEWAY_DIR. bbolt holds an exclusive process lock
// until Close or process exit. This empty database never contains keys.
func (systemVault) lockIdentity() (func(), error) {
	u, err := user.Current()
	if err != nil || !filepath.IsAbs(u.HomeDir) {
		return nil, errors.New("cannot locate gateway identity lock directory")
	}
	return lockDevice(u.HomeDir)
}

func lockDevice(root string) (func(), error) {
	path := filepath.Join(root, ".memro-gateway-identity.lock")
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return nil, denied
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	db, err := bolt.Open(path, 0600, &bolt.Options{Timeout: 10 * time.Second})
	if err != nil {
		return nil, fmt.Errorf("cannot lock gateway identity: %w", err)
	}
	return func() { db.Close() }, nil
}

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

var expiredIdentity = errors.New("gateway identity expired. Check your clock, then run gateway renew and pair again")
var storeUnavailable = errors.New("OS key store unavailable")

type devicePair struct{ Cert, Private []byte }

func generateIdentity(now time.Time) (string, error) {
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return "", err
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), DNSNames: []string{serverName},
		NotBefore: now.Add(-time.Minute), NotAfter: now.AddDate(1, 0, 0),
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
	}
	cert, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, key)
	if err != nil {
		return "", err
	}
	private, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return "", err
	}
	encoded, err := json.Marshal(devicePair{cert, private})
	return string(encoded), err
}

func parseIdentity(value string) (tls.Certificate, error) {
	var pair devicePair
	if json.Unmarshal([]byte(value), &pair) != nil {
		return tls.Certificate{}, storeUnavailable
	}
	leaf, err := x509.ParseCertificate(pair.Cert)
	if err != nil || leaf.IsCA || leaf.VerifyHostname(serverName) != nil {
		return tls.Certificate{}, denied
	}
	secret, err := x509.ParsePKCS8PrivateKey(pair.Private)
	key, ok := secret.(ed25519.PrivateKey)
	now := time.Now()
	if err != nil || !ok || !key.Public().(ed25519.PublicKey).Equal(leaf.PublicKey) || now.Before(leaf.NotBefore) {
		return tls.Certificate{}, denied
	}
	if now.After(leaf.NotAfter) {
		return tls.Certificate{}, expiredIdentity
	}
	return tls.Certificate{Certificate: [][]byte{pair.Cert}, PrivateKey: key, Leaf: leaf}, nil
}

// Only a missing device can be initialized automatically.
func identity(keys vault) (tls.Certificate, error) {
	value, err := keys.get("device")
	if errors.Is(err, keyring.ErrNotFound) {
		return installIdentity(keys, "")
	}
	if err != nil {
		return tls.Certificate{}, storeUnavailable
	}
	return parseIdentity(value)
}

// Re-read under the lock. A concurrent creator wins, and a renewal can
// replace only the exact expired entry confirmed before taking the lock.
func installIdentity(keys vault, expired string) (tls.Certificate, error) {
	unlock, err := keys.lockIdentity()
	if err != nil {
		return tls.Certificate{}, err
	}
	defer unlock()
	current, err := keys.get("device")
	if expired == "" {
		if err == nil {
			return parseIdentity(current)
		}
		if !errors.Is(err, keyring.ErrNotFound) {
			return tls.Certificate{}, storeUnavailable
		}
	} else {
		if err != nil || current != expired {
			return tls.Certificate{}, denied
		}
		if _, err = parseIdentity(current); !errors.Is(err, expiredIdentity) {
			return tls.Certificate{}, denied
		}
	}
	value, err := generateIdentity(time.Now())
	if err != nil {
		return tls.Certificate{}, err
	}
	if err = keys.set("device", value); err != nil {
		return tls.Certificate{}, storeUnavailable
	}
	stored, err := keys.get("device")
	if err != nil || stored != value {
		return tls.Certificate{}, storeUnavailable
	}
	return parseIdentity(stored)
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
