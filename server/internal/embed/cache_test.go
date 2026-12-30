// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package embed

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestConcurrentRecall(t *testing.T) {
	var calls atomic.Int32
	gate := make(chan struct{})
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		<-gate
		fmt.Fprint(w, `{"data":[{"embedding":[1,2]}]}`)
	}))
	defer host.Close()
	p := New("openai", "test", "fake", "", host.URL, 16)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for range 32 {
		wg.Go(func() {
			v, err := p.EmbedQuery(ctx, "same")
			if err != nil || len(v) != 2 {
				t.Errorf("got %v, %v", v, err)
			}
		})
	}
	for p.Misses.Load() < 32 && ctx.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	close(gate)
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatalf("32 identical concurrent misses made %d provider calls", calls.Load())
	}
}

func TestRecallCancellationAndRetry(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch calls.Add(1) {
		case 1:
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		case 2:
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		fmt.Fprint(w, `{"data":[{"embedding":[1,2]}]}`)
	}))
	defer host.Close()
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	p := New("openai", "test", "fake", "", host.URL, 16)
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	first, cancel := context.WithCancel(ctx)
	defer cancel()
	err1, err2 := make(chan error, 1), make(chan error, 1)
	go func() { _, err := p.EmbedQuery(first, "shared"); err1 <- err }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	go func() { _, err := p.EmbedQuery(ctx, "shared"); err2 <- err }()
	for p.Misses.Load() < 2 && ctx.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	cancel()
	if err := <-err1; err != context.Canceled {
		t.Fatal(err)
	}
	close(release)
	if err := <-err2; err != nil {
		t.Fatal(err)
	}
	if _, err := p.EmbedQuery(ctx, "shared"); err != nil || calls.Load() != 1 {
		t.Fatal("survivor lost its result")
	}
	if _, err := p.EmbedQuery(ctx, "different"); err == nil {
		t.Fatal("provider failure suppressed")
	}
	if _, err := p.EmbedQuery(ctx, "different"); err != nil || calls.Load() != 3 {
		t.Fatal("failed lookup not retried")
	}
}

func TestLastWaiterCancelsProvider(t *testing.T) {
	started, aborted := make(chan struct{}), make(chan struct{})
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		close(started)
		<-r.Context().Done()
		close(aborted)
	}))
	defer host.Close()
	defer host.CloseClientConnections()
	p := New("openai", "test", "fake", "", host.URL, 16)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := p.EmbedQuery(ctx, "alone"); done <- err }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("provider not started")
	}
	cancel()
	if err := <-done; err != context.Canceled {
		t.Fatal(err)
	}
	select {
	case <-aborted:
	case <-time.After(5 * time.Second):
		t.Fatal("provider still running")
	}
}
