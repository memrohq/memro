// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// A real pipe flood, including an oversized frame. Only an approval
// response AND the result handler closing stdin allow the expected exit.
func fakeFlood() {
	next := lineReader()
	next()
	say := func(s string) {
		fmt.Printf(`{"message":{"content":[{"type":"text","text":"%s"}]},"type":"assistant"}`+"\n", s)
	}
	say(strings.Repeat("x", 1<<20))
	line := strings.Repeat("y", 512)
	for range 5000 {
		say(line)
	}
	fmt.Println(`{"type":"control_request","request_id":"a","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"pwd"}}}`)
	response := obj(next()["response"])
	if response["request_id"] != "a" || obj(response["response"])["behavior"] != "allow" {
		os.Exit(11)
	}
	fmt.Println(`{"type":"error","error":"provider failed after flood"}`)
	fmt.Println(`{"type":"result","subtype":"success"}`)
	io.Copy(io.Discard, os.Stdin)
	os.Exit(17)
}

func TestPhase1SustainedOutput(t *testing.T) {
	l := testLimits(t)
	l.frameBytes = 8192
	l.outputBytes = 1024
	t.Setenv("MEMROD_FAKE", "flood")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	var output bytes.Buffer
	var prompt string
	a, err := claude(ctx, driverArgs{
		limits: l, cwd: t.TempDir(), task: "flood",
		ask: func(what string) answer { prompt = what; return answer{allow: true} },
		out: boundedOutput(l.outputBytes, func(s string, _ bool) { fmt.Fprintln(&output, s) }),
	})
	if err != nil {
		t.Fatal(err)
	}
	err = a.wait()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 17 || !strings.Contains(err.Error(), "provider failed after flood") || prompt != "Bash pwd" {
		t.Fatalf("lost approval, result, exit or error: prompt=%q err=%v", prompt, err)
	}
	if !strings.Contains(output.String(), truncated) || output.Len() > 16*(l.outputBytes+len(truncated)+1) {
		t.Fatalf("unbounded or unmarked output: %d bytes", output.Len())
	}
}

func TestPhase1ActivityBackpressure(t *testing.T) {
	a := activity{limit: 8}
	line := strings.Repeat("💡", 10000)
	for range 10000 {
		a.add("message", line)
	}
	if len(a.pending) != 9 || a.pending[8].Text != truncated {
		t.Fatalf("pending lines: %d", len(a.pending))
	}
	for _, v := range a.pending {
		if len(v.Text) > 2000 || !strings.HasSuffix(v.Text, truncated) {
			t.Fatalf("unmarked activity: %d bytes", len(v.Text))
		}
	}
}

func TestPhase1OversizedEventsStayFramed(t *testing.T) {
	// An oversized array cannot be compacted like a text string. It must
	// still be drained before the reader handles the next control event.
	input := `{"content":[` + strings.Repeat("0,", 20000) + `1]}` + "\n" +
		`{"type":"control_request","request":{"input":"` + strings.Repeat("x", 20000) + `"},"request_id":"large"}` + "\n" +
		`{"type":"control_request","request_id":"next"}` + "\n" +
		`{"message":"` + strings.Repeat(`\"`, 10000) + `","type":"result","is_error":true}` + "\n"
	var events []map[string]any
	var markers, problems int
	readEvents(strings.NewReader(input), 8192, func(m map[string]any) { events = append(events, m) }, func() { markers++ }, func(error) { problems++ })
	if markers != 3 || problems != 2 || len(events) != 3 || events[0]["request_id"] != "large" || events[0]["oversized"] != true || events[1]["request_id"] != "next" || events[2]["is_error"] != true {
		t.Fatalf("after overflow: %d markers, %d errors, %v", markers, problems, events)
	}
}
