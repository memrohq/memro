// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

type coordinator struct {
	addr, token string
	pid         int
}

var unavailable = errors.New("offline coordinator unavailable")

func local(home string) (coordinator, error) {
	var cfg struct {
		Port, PID int
		Token     string
		Enabled   bool
	}
	data, err := os.ReadFile(filepath.Join(home, ".memro", "local.json"))
	if err != nil || json.Unmarshal(data, &cfg) != nil || !cfg.Enabled || cfg.PID < 1 || cfg.Port < 1024 || cfg.Port > 65535 || len(cfg.Token) < 16 {
		return coordinator{}, unavailable
	}
	return coordinator{fmt.Sprintf("127.0.0.1:%d", cfg.Port), cfg.Token, cfg.PID}, nil
}

// Prove possession of the local key before sending it. Use the SAME socket
// so port reuse between the proof and the request cannot redirect the key.
func (c coordinator) call(op string, payload any, result any) error {
	return c.callUntil(op, payload, result, time.Time{})
}

func (c coordinator) callUntil(op string, payload any, result any, deadline time.Time) error {
	switch op {
	case "active", "claim", "release":
	default:
		return unavailable
	}
	dialer := net.Dialer{Timeout: time.Second, Deadline: deadline}
	conn, err := dialer.Dial("tcp4", c.addr)
	if err != nil {
		return unavailable
	}
	defer conn.Close()
	if limit := time.Now().Add(3 * time.Second); deadline.IsZero() || limit.Before(deadline) {
		deadline = limit
	}
	if conn.SetDeadline(deadline) != nil {
		return unavailable
	}
	reader := bufio.NewReader(conn)
	exchange := func(route string, body any, out any, authenticated bool) error {
		method := "GET"
		var input io.Reader
		if body != nil {
			method = "POST"
			raw, err := json.Marshal(body)
			if err != nil {
				return unavailable
			}
			input = bytes.NewReader(raw)
		}
		req, err := http.NewRequest(method, "http://"+c.addr+route, input)
		if err != nil {
			return unavailable
		}
		if authenticated {
			req.Header.Set("Authorization", "Bearer "+c.token)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if req.Write(conn) != nil {
			return unavailable
		}
		res, err := http.ReadResponse(reader, req)
		if err != nil {
			return unavailable
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return unavailable
		}
		data, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
		if err != nil || len(data) >= 4<<20 || json.Unmarshal(data, out) != nil {
			return unavailable
		}
		return nil
	}
	nonce := secret()
	var proof struct {
		Proof   string
		PID     int
		Offline bool `json:"offline_only"`
	}
	mac := hmac.New(sha256.New, []byte(c.token))
	mac.Write([]byte(nonce))
	if exchange("/health?nonce="+nonce, nil, &proof, false) != nil || !proof.Offline || proof.PID != c.pid ||
		!hmac.Equal([]byte(proof.Proof), []byte(hex.EncodeToString(mac.Sum(nil)))) {
		return unavailable
	}
	return exchange("/coordination/"+op, payload, result, true)
}

type lease struct {
	Resource string
	Session  string    `json:"session_id"`
	ID       string    `json:"lease_id"`
	Expires  time.Time `json:"expires_at"`
	Released string    `json:"released_at"`
}

func (c coordinator) active() ([]lease, error) {
	return c.activeUntil(time.Time{})
}
func (c coordinator) activeUntil(deadline time.Time) ([]lease, error) {
	var snapshot struct{ Claims []lease }
	if c.callUntil("active", nil, &snapshot, deadline) != nil || snapshot.Claims == nil {
		return nil, unavailable
	}
	return snapshot.Claims, nil
}

func (c coordinator) release(resource, session, id string) error {
	var receipt struct{ Released bool }
	if c.call("release", map[string]string{"resource": resource, "session_id": session, "lease_id": id}, &receipt) != nil || !receipt.Released {
		return unavailable
	}
	return nil
}
