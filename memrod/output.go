// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

const truncated = "[output truncated]"

func limitText(text string, n int) string {
	if len(text) <= n {
		return strings.Clone(text)
	}
	return strings.ToValidUTF8(text[:n-len(truncated)], "") + truncated
}

// Only ordinary display text goes through this budget. The reader dispatches
// protocol messages first, and writes synchronously to apply backpressure.
func boundedOutput(outputPerSecond int, write func(string, bool)) func(string, bool) {
	var until time.Time
	var remaining int
	return func(text string, quiet bool) {
		if now := time.Now(); !now.Before(until) {
			until = now.Add(time.Second)
			remaining = outputPerSecond
		}
		if remaining < 0 {
			return
		}
		if len(text)+1 > remaining {
			if remaining > len(truncated) {
				write(limitText(text, remaining-1), quiet)
			} else {
				write(truncated, false)
			}
			remaining = -1
			return
		}
		remaining -= len(text) + 1
		write(text, quiet)
	}
}

// JSONL is framed before decoding. A long or unterminated line cannot make
// the reader grow. Drain its remainder so the next event stays in sync.
func readEvents(src io.Reader, maxFrame int, onLine func(map[string]any), onTruncate func(), onError func(error)) {
	r := bufio.NewReaderSize(src, maxFrame)
	for {
		line, err := r.ReadSlice('\n')
		oversized := errors.Is(err, bufio.ErrBufferFull)
		if oversized {
			onTruncate()
			// Retain the envelope of an oversized message (the method, id or
			// status may follow the large string).
			line, err = compactFrame(r, line, maxFrame)
			if line == nil {
				onError(errors.New("agent event metadata exceeds MEMROD_FRAME_BYTES"))
			}
		}
		if len(bytes.TrimSpace(line)) != 0 {
			var m map[string]any
			if e := json.Unmarshal(line, &m); e != nil {
				onError(fmt.Errorf("agent JSON: %w", e))
			} else if oversized && (m["type"] == "control_request" || (m["id"] != nil && m["method"] != nil)) {
				// Never authorize a command or echo updatedInput reconstructed
				// from truncated fields. Forward its ID for an explicit denial.
				onError(errors.New("permission request exceeds MEMROD_FRAME_BYTES"))
				onLine(map[string]any{"type": m["type"], "id": m["id"], "request_id": m["request_id"], "method": m["method"], "oversized": true})
			} else {
				onLine(m)
			}
		}
		if err != nil {
			if err != io.EOF {
				onError(err)
			}
			return
		}
	}
}

// For oversized frames only, replace the body of long JSON strings without
// changing field boundaries, even when a quote is escaped across chunks.
func compactFrame(r *bufio.Reader, part []byte, maxFrame int) ([]byte, error) {
	var line []byte
	start := -1
	escaped := false
	err := bufio.ErrBufferFull
	for {
		for _, b := range part {
			if len(line) >= maxFrame {
				for err == bufio.ErrBufferFull {
					_, err = r.ReadSlice('\n')
				}
				return nil, err
			}
			if start < 0 {
				if b == '"' {
					start = len(line)
				}
				line = append(line, b)
				continue
			}
			if b == '"' && !escaped {
				if len(line)-start > 4096 {
					line = append(line[:start+1], truncated...)
				}
				line = append(line, b)
				start = -1
			} else if len(line)-start <= 4096 {
				line = append(line, b)
			}
			escaped = !escaped && b == '\\'
		}
		if err != bufio.ErrBufferFull {
			return line, err
		}
		part, err = r.ReadSlice('\n')
	}
}
