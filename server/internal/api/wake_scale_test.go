// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//go:build push_bench

package api_test

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"testing"
	"time"
)

// TestIdleMachineWakeLatency exercises the complete loopback path from a
// remote sender through Postgres, SSE, coordinator sync and the separate
// worker. Only the final terminal executable is a fixture. Run via bench/scale.
func TestIdleMachineWakeLatency(t *testing.T) {
	e := setup(t)
	_, session := e.dashboardSession(uniqueEmail("wake-scale"))
	key := e.createKey(session)
	home := t.TempDir()
	// Isolate PATH as well as HOME. Never touch a developer's real terminal.
	shim := `#!/bin/sh
[ "$1" = thread ] && [ "$2" = send ] && [ "$3" = fixture ] || exit 1
printf x >> "$HOME/received"
`
	if err := os.WriteFile(filepath.Join(home, "t3"), []byte(shim), 0700); err != nil {
		t.Fatal(err)
	}
	module, err := filepath.Abs("../../../cli/src/local.js")
	if err != nil {
		t.Fatal(err)
	}
	const start = `
 import {pathToFileURL} from "node:url";
 import fs from "node:fs";
 const {serve}=await import(pathToFileURL(process.argv[2]));
 const local=await serve({port:0,cloud:{api:process.env.TEST_API,apiKey:process.env.TEST_KEY},
   fetchImpl:async (url, options)=>{
     const response=await fetch(url,options);
     if(url.includes("/machines/stream") && response.ok) fs.writeFileSync("ready","");
     return response;
   }});
 const session_id="codex:abcdef01";
 local.coordinator.routes["POST /coordination/claim"]({resource:"agents/"+session_id,session_id,intent:"idle",
   status:{v:1,state:"idle",tool:"codex",workspace:{kind:"t3",id:"fixture",verified:true}}});
 await local.tick(true);
 process.stdin.resume();
 process.stdin.once("end",()=>local.close());
 `
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--input-type=module", "-e", start, ".", module)
	cmd.Dir = home
	cmd.Env = []string{"PATH=" + home, "HOME=" + home, "MEMRO_HOME=" + home, "TEST_API=" + e.srv.URL, "TEST_KEY=" + key, "MEMRO_DISABLE_CONFLICT_SCAN=1"}
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { stdin.Close(); cancel(); _ = cmd.Wait() }()
	waitFor := func(file string, size int64) {
		t.Helper()
		for until := time.Now().Add(5 * time.Second); time.Now().Before(until); {
			if stat, err := os.Stat(filepath.Join(home, file)); err == nil && stat.Size() >= size {
				return
			}
			time.Sleep(time.Millisecond)
		}
		t.Fatalf("timeout waiting for %s (%d)", file, size)
	}
	waitFor("ready", 0)
	samples, _ := strconv.Atoi(os.Getenv("SCALE_SAMPLES"))
	if samples < 1 {
		samples = 100
	}
	latencies := make([]time.Duration, samples)
	for i := range latencies {
		start := time.Now()
		code, data := e.do(nil, "", http.MethodPost, "/coordination/intent", j(map[string]any{
			"resource": "inbox/codex:abcdef01", "session_id": "claude-code:12345678", "intent": fmt.Sprintf("benchmark %d", i),
		}), bearer(key))
		e.must(http.StatusOK, code, data, "send to idle machine")
		waitFor("received", int64(i+1))
		latencies[i] = time.Since(start)
	}
	sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
	fmt.Printf("SCALE Idle machine wake (loopback, terminal fixture, %d samples) p50 %v, p95 %v, max %v\n", samples, latencies[(samples*50+99)/100-1], latencies[(samples*95+99)/100-1], latencies[samples-1])
}
