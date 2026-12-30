// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Command coordload load-tests Memro coordination: many agent sessions on one
// key claiming files at once, plus how fast the change stream reports a claim.
// It registers a throwaway agent identity and deletes it afterwards.
//
//	go run ./cmd/coordload -api https://api-staging.memro.co -sessions 1000 -claims 5
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type client struct {
	api  string
	id   string
	priv ed25519.PrivateKey
	http *http.Client
}

func (c *client) request(ctx context.Context, method, path string, body any, session string) (*http.Request, error) {
	var raw []byte
	if body != nil {
		raw, _ = json.Marshal(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.api+path, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	req.Header.Set("X-Agent-Id", c.id)
	req.Header.Set("X-Timestamp", ts)
	req.Header.Set("X-Signature-Version", "2")
	req.Header.Set("X-Signature", hex.EncodeToString(ed25519.Sign(c.priv, []byte(ts+"\n"+method+"\n"+req.URL.RequestURI()+"\n"+string(raw)))))
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if session != "" {
		req.Header.Set("X-Session-Id", session)
	}
	return req, nil
}

func (c *client) do(ctx context.Context, method, path string, body any, session string) (int, []byte, error) {
	req, err := c.request(ctx, method, path, body, session)
	if err != nil {
		return 0, nil, err
	}
	res, err := c.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, b, nil
}

// pct returns the p-th percentile (0–100) of sorted durations.
func pct(sorted []time.Duration, p float64) time.Duration {
	if len(sorted) == 0 {
		return 0
	}
	i := int(float64(len(sorted)-1) * p / 100)
	return sorted[i]
}

func main() {
	api := flag.String("api", "http://localhost:8081", "Memro API base URL")
	sessions := flag.Int("sessions", 1000, "agent sessions on one key")
	claims := flag.Int("claims", 5, "files each session claims")
	shared := flag.Int("shared", 20, "files every session also tries, to cause refusals (0 for none)")
	budget := flag.Duration("p99", 0, "fail if claim p99 latency is above this (0 to only report)")
	flag.Parse()

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	c := &client{api: strings.TrimRight(*api, "/"), id: hex.EncodeToString(pub), priv: priv,
		http: &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 512}}}
	ctx := context.Background()

	code, b, err := c.do(ctx, "POST", "/identity", map[string]any{"public_key": c.id}, "")
	if err != nil || code >= 300 {
		fmt.Fprintf(os.Stderr, "register agent: %d %s %v\n", code, b, err)
		os.Exit(1)
	}
	defer func() {
		if code, b, err := c.do(ctx, "DELETE", "/identity/"+c.id, nil, ""); err != nil || code >= 300 {
			fmt.Fprintf(os.Stderr, "delete agent %s: %d %s %v\n", c.id, code, b, err)
		}
	}()

	// Watch the stream, to time how fast a claim shows up.
	changes := make(chan time.Time, 64)
	streamCtx, stopStream := context.WithCancel(ctx)
	defer stopStream()
	if req, err := c.request(streamCtx, "GET", "/coordination/stream", nil, "coordload-watch"); err == nil {
		if res, err := (&http.Client{}).Do(req); err == nil && res.StatusCode == 200 {
			go func() {
				defer res.Body.Close()
				sc := bufio.NewScanner(res.Body)
				for sc.Scan() {
					if sc.Text() == "event: change" {
						select {
						case changes <- time.Now():
						default:
						}
					}
				}
			}()
		} else {
			fmt.Println("stream: not available")
		}
	}
	time.Sleep(500 * time.Millisecond)

	var (
		mu        sync.Mutex
		latencies []time.Duration
		byCode    = map[int]int{}
		granted   int
		denied    int
		failures  int
	)
	record := func(d time.Duration, code int, body []byte, err error) {
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			failures++
			return
		}
		byCode[code]++
		if code == 200 {
			latencies = append(latencies, d)
			if bytes.Contains(body, []byte(`"granted":true`)) {
				granted++
			} else {
				denied++
			}
		}
	}

	start := time.Now()
	var wg sync.WaitGroup
	for s := range *sessions {
		wg.Add(1)
		go func() {
			defer wg.Done()
			session := fmt.Sprintf("coordload:%d", s)
			paths := make([]string, 0, *claims+1)
			for f := range *claims {
				paths = append(paths, fmt.Sprintf("coordload/s%d/f%d.go", s, f))
			}
			if *shared > 0 {
				paths = append(paths, fmt.Sprintf("coordload/shared/f%d.go", s%*shared))
			}
			for _, p := range paths {
				t := time.Now()
				code, body, err := c.do(ctx, "POST", "/coordination/claim", map[string]any{"resource": p, "intent": "load test", "session_id": session, "ttl_seconds": 120}, session)
				record(time.Since(t), code, body, err)
			}
		}()
	}
	wg.Wait()
	took := time.Since(start)

	// One more claim with the stream quiet, to time the change signal.
	for len(changes) > 0 {
		<-changes
	}
	t := time.Now()
	c.do(ctx, "POST", "/coordination/claim", map[string]any{"resource": "coordload/probe.go", "intent": "probe", "session_id": "coordload-probe"}, "coordload-probe")
	streamLatency := "no change event within 5 s"
	select {
	case at := <-changes:
		streamLatency = at.Sub(t).Round(time.Millisecond).String()
	case <-time.After(5 * time.Second):
	}

	sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
	total := granted + denied
	fmt.Printf("sessions %d × claims %d (+%d shared files) against %s\n", *sessions, *claims, *shared, c.api)
	fmt.Printf("answered %d in %s (%.0f claims/s): %d granted, %d refused (expected on shared files)\n", total, took.Round(time.Millisecond), float64(total)/took.Seconds(), granted, denied)
	fmt.Printf("claim latency p50 %s  p95 %s  p99 %s  max %s\n", pct(latencies, 50).Round(time.Millisecond), pct(latencies, 95).Round(time.Millisecond), pct(latencies, 99).Round(time.Millisecond), pct(latencies, 100).Round(time.Millisecond))
	fmt.Printf("status codes %v, transport errors %d\n", byCode, failures)
	fmt.Printf("stream: a claim reached a watcher in %s\n", streamLatency)

	bad := failures > 0 || byCode[429] > 0
	for code := range byCode {
		bad = bad || code >= 500
	}
	if *budget > 0 && pct(latencies, 99) > *budget {
		fmt.Printf("FAIL: p99 %s is over the %s budget\n", pct(latencies, 99), *budget)
		bad = true
	}
	if bad {
		os.Exit(1)
	}
}
