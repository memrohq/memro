// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"fmt"
	"os"
	"runtime"
	"strings"
)

func sampleHost() (resources, error) {
	mem, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return resources{}, err
	}
	avg, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return resources{}, err
	}
	var load float64
	if _, err := fmt.Sscan(string(avg), &load); err != nil {
		return resources{}, err
	}
	var kb int64
	for line := range strings.SplitSeq(string(mem), "\n") {
		if strings.HasPrefix(line, "MemAvailable:") {
			if _, err := fmt.Sscanf(line, "MemAvailable: %d kB", &kb); err != nil {
				return resources{}, err
			}
			return resources{kb >> 10, load, float64(runtime.NumCPU())}, nil
		}
	}
	return resources{}, fmt.Errorf("missing MemAvailable in /proc/meminfo")
}
