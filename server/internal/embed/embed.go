// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package embed talks to the embedding / vision / transcription providers.
package embed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/memrohq/memro/server/internal/recallcache"
)

var ErrDisabled = errors.New("embedding provider not configured")

type Provider struct {
	name     string
	model    string
	apiKey   string
	endpoint string
	base     string
	http     *http.Client

	mu       sync.Mutex
	cache    *recallcache.Cache[[]float32]
	flights  map[string]*flight
	maxCache int
	Hits     atomic.Uint64
	Misses   atomic.Uint64
}

type flight struct {
	done    chan struct{}
	vec     []float32
	err     error
	cancel  context.CancelFunc
	waiting int
}

const queryCacheTTL = time.Hour

// New builds a provider. baseURL overrides the API host (e.g. a proxy or an
// OpenAI-compatible server); leave it empty for the provider default.
func New(provider, model, openAIKey, voyageKey, baseURL string, maxCache int) *Provider {
	p := &Provider{
		http:     &http.Client{Timeout: 30 * time.Second},
		cache:    recallcache.New[[]float32](maxCache, 32<<20, queryCacheTTL),
		flights:  make(map[string]*flight),
		maxCache: maxCache,
	}
	switch provider {
	case "voyageai", "voyage", "anthropic":
		p.name, p.apiKey = "voyageai", voyageKey
		p.model = defaultStr(model, "voyage-3")
	default:
		p.name, p.apiKey = "openai", openAIKey
		p.model = defaultStr(model, "text-embedding-3-small")
	}
	p.base = "https://api.openai.com"
	if p.name == "voyageai" {
		p.base = "https://api.voyageai.com"
	}
	if baseURL != "" {
		p.base = strings.TrimRight(baseURL, "/")
	}
	p.endpoint = p.base + "/v1/embeddings"
	return p
}

func (p *Provider) Name() string  { return p.name }
func (p *Provider) Model() string { return p.model }

// Enabled reports whether an API key is configured.
func (p *Provider) Enabled() bool { return p.apiKey != "" }

func (p *Provider) Dimension() int {
	switch p.model {
	case "text-embedding-3-large":
		return 3072
	case "voyage-3-lite":
		return 512
	}
	if p.name == "voyageai" {
		return 1024
	}
	return 1536
}

// CachedQuery returns a read-only vector without starting or waiting for model
// work. A miss is counted only if the caller proceeds to EmbedQuery.
func (p *Provider) CachedQuery(ctx context.Context, text string) ([]float32, bool) {
	if ctx.Err() != nil {
		return nil, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cachedQueryLocked(text)
}

func (p *Provider) cachedQueryLocked(text string) ([]float32, bool) {
	v, ok := p.cache.Get(text, time.Now())
	if ok {
		p.Hits.Add(1)
	}
	return v, ok
}

// EmbedQuery embeds a single query string, using a TTL cache.
func (p *Provider) EmbedQuery(ctx context.Context, text string) ([]float32, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.Lock()
	if v, ok := p.cachedQueryLocked(text); ok {
		p.mu.Unlock()
		return v, nil
	}
	p.Misses.Add(1)
	f := p.flights[text]
	if f == nil {
		// A single canceled caller must not abort another caller's lookup.
		shared, cancel := context.WithCancel(context.WithoutCancel(ctx))
		f = &flight{done: make(chan struct{}), cancel: cancel}
		p.flights[text] = f
		go p.fetchQuery(shared, text, f)
	}
	f.waiting++
	p.mu.Unlock()
	select {
	case <-f.done:
		return f.vec, f.err
	case <-ctx.Done():
		p.mu.Lock()
		f.waiting--
		if f.waiting == 0 && p.flights[text] == f {
			delete(p.flights, text)
			f.cancel()
		}
		p.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (p *Provider) fetchQuery(ctx context.Context, text string, f *flight) {
	defer f.cancel()
	vecs, err := p.EmbedBatch(ctx, []string{text})
	if err == nil {
		f.vec = vecs[0]
	}
	f.err = err
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.flights[text] == f {
		delete(p.flights, text)
		if err == nil {
			p.cache.Set(text, "", f.vec, cap(f.vec)*4, time.Now())
		}
	}
	close(f.done)
}

type CacheStats struct {
	Size, MaxSize int
	Hits, Misses  uint64
	TTLSeconds    int
}

func (p *Provider) CacheStats() CacheStats {
	p.mu.Lock()
	defer p.mu.Unlock()
	return CacheStats{Size: p.cache.Len(), MaxSize: p.maxCache, Hits: p.Hits.Load(), Misses: p.Misses.Load(), TTLSeconds: int(queryCacheTTL.Seconds())}
}

// EmbedBatch embeds several texts in one call (no cache).
func (p *Provider) EmbedBatch(ctx context.Context, texts []string) ([][]float32, error) {
	if !p.Enabled() {
		return nil, ErrDisabled
	}
	if p.LocalBGE() {
		return p.embedLocalChunks(ctx, texts)
	}
	return p.embedInputs(ctx, texts)
}

func (p *Provider) embedInputs(ctx context.Context, texts []string) ([][]float32, error) {
	var out struct {
		Data []struct {
			Embedding []float32 `json:"embedding"`
			Index     int       `json:"index"`
		} `json:"data"`
	}
	if err := p.postJSON(ctx, p.endpoint, map[string]any{"model": p.model, "input": texts}, &out); err != nil {
		return nil, err
	}
	if len(out.Data) != len(texts) {
		return nil, fmt.Errorf("%s returned %d embeddings for %d inputs", p.name, len(out.Data), len(texts))
	}
	vecs := make([][]float32, len(texts))
	for i, d := range out.Data {
		idx := d.Index
		if idx < 0 || idx >= len(vecs) {
			idx = i
		}
		vecs[idx] = d.Embedding
	}
	return vecs, nil
}

// ChatUsage is the tokens a chat completion used, as the model reports them.
type ChatUsage struct {
	Input  int64 `json:"prompt_tokens"`
	Output int64 `json:"completion_tokens"`
}

// DescribeImage asks GPT-4o for a short description (OpenAI only).
func (p *Provider) DescribeImage(ctx context.Context, base64Image, mime string) (string, ChatUsage, error) {
	if p.name != "openai" {
		return "", ChatUsage{}, errors.New("vision analysis requires EMBEDDING_PROVIDER=openai")
	}
	if !p.Enabled() {
		return "", ChatUsage{}, ErrDisabled
	}
	body := map[string]any{
		"model": "gpt-4o",
		"messages": []any{map[string]any{
			"role": "user",
			"content": []any{
				map[string]any{"type": "text", "text": "Describe this image in 1-2 concise sentences. Focus on key objects and context for a semantic memory system."},
				map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:" + mime + ";base64," + base64Image}},
			},
		}},
		"max_tokens": 300,
	}
	var out struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage ChatUsage `json:"usage"`
	}
	if err := p.postJSON(ctx, p.base+"/v1/chat/completions", body, &out); err != nil {
		return "", ChatUsage{}, err
	}
	if len(out.Choices) == 0 {
		return "", out.Usage, errors.New("no vision description returned")
	}
	return out.Choices[0].Message.Content, out.Usage, nil
}

// Transcribe sends audio to Whisper (OpenAI only).
func (p *Provider) Transcribe(ctx context.Context, fileName string, audio []byte) (string, error) {
	if p.name != "openai" {
		return "", errors.New("audio transcription requires EMBEDDING_PROVIDER=openai")
	}
	if !p.Enabled() {
		return "", ErrDisabled
	}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField("model", "whisper-1")
	part, err := w.CreateFormFile("file", fileName)
	if err != nil {
		return "", err
	}
	if _, err := part.Write(audio); err != nil {
		return "", err
	}
	if err := w.Close(); err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.base+"/v1/audio/transcriptions", &buf)
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", w.FormDataContentType())
	var out struct {
		Text string `json:"text"`
	}
	if err := p.do(req, &out); err != nil {
		return "", err
	}
	return out.Text, nil
}

func (p *Provider) postJSON(ctx context.Context, url string, body, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	return p.do(req, out)
}

// APIError is a provider's non-2xx answer.
type APIError struct {
	Status int
	msg    string
}

func (e *APIError) Error() string { return e.msg }

// Rejected reports whether the provider refused the input itself (too long,
// malformed), as opposed to a rate limit, an auth problem or an outage.
func Rejected(err error) bool {
	var e *APIError
	return errors.As(err, &e) && (e.Status == http.StatusBadRequest || e.Status == http.StatusRequestEntityTooLarge || e.Status == http.StatusUnprocessableEntity)
}

func (p *Provider) do(req *http.Request, out any) error {
	req.Header.Set("Authorization", "Bearer "+p.apiKey)
	resp, err := p.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return &APIError{Status: resp.StatusCode, msg: fmt.Sprintf("%s API error %d: %s", p.name, resp.StatusCode, msg)}
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func defaultStr(v, def string) string {
	if v != "" {
		return v
	}
	return def
}
