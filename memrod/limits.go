// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"fmt"
	"math"
	"os"
	"strconv"
)

type limits struct {
	agents                                                 int
	claude, codex                                          estimate
	logBytes                                               int64
	keep, outputBytes, frameBytes, activityLines, controls int
}

func readLimits() (limits, error) {
	var err error
	integer := func(name string, fallback, low, high int) int {
		raw := os.Getenv("MEMROD_" + name)
		if raw == "" {
			return fallback
		}
		n, e := strconv.Atoi(raw)
		if e != nil || n < low || n > high {
			err = fmt.Errorf("MEMROD_%s must be an integer between %d and %d", name, low, high)
		}
		return n
	}
	adapter := func(name string, mib int, cpu float64) estimate {
		key := "MEMROD_CPU_" + name
		if raw := os.Getenv(key); raw != "" {
			n, e := strconv.ParseFloat(raw, 64)
			if e != nil || math.IsInf(n, 0) || math.IsNaN(n) || n <= 0 {
				err = fmt.Errorf("%s must be a positive number of cores", key)
			}
			cpu = n
		}
		return estimate{int64(integer("MEM_"+name+"_MB", mib, 1, math.MaxInt32)), cpu}
	}
	l := limits{
		agents:        integer("MAX_AGENTS", 4, 1, math.MaxInt32),
		claude:        adapter("CLAUDE", 512, .5),
		codex:         adapter("CODEX", 256, .25),
		logBytes:      int64(integer("LOG_MB", 10, 1, math.MaxInt32)) << 20,
		keep:          integer("LOG_KEEP", 3, 0, 1000),
		outputBytes:   integer("OUTPUT_BYTES", 256<<10, 64, math.MaxInt32),
		frameBytes:    integer("FRAME_BYTES", 8<<20, 8192, math.MaxInt32),
		activityLines: integer("ACTIVITY_LINES", 100, 1, math.MaxInt32),
		controls:      integer("CONTROL_SLOTS", 4, 1, math.MaxInt32),
	}
	return l, err
}

func (l limits) need(adapter string) estimate {
	if os.Getenv("MEMROD_FAKE_AGENT") != "" {
		return estimate{MiB: 1, CPU: 0.001}
	}
	if adapter == "codex" {
		return l.codex
	}
	return l.claude
}
