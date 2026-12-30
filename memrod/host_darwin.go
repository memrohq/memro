// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"fmt"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

func sampleHost() (resources, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	vm, err := exec.CommandContext(ctx, "/usr/bin/vm_stat").Output()
	if err != nil {
		return resources{}, fmt.Errorf("vm_stat: %w", err)
	}
	up := exec.CommandContext(ctx, "/usr/bin/uptime")
	up.Env = []string{"LC_ALL=C"}
	out, err := up.Output()
	if err != nil {
		return resources{}, fmt.Errorf("uptime: %w", err)
	}
	return macResources(string(vm), string(out))
}

func macResources(vm, up string) (resources, error) {
	// macOS keeps a large reclaimable inactive cache even on an idle machine.
	var page, free, inactive int64
	if _, err := fmt.Sscanf(vm, "Mach Virtual Memory Statistics: (page size of %d bytes)", &page); err != nil {
		return resources{}, err
	}
	for line := range strings.SplitSeq(vm, "\n") {
		switch {
		case strings.HasPrefix(line, "Pages free:"):
			fmt.Sscanf(line, "Pages free: %d", &free)
		case strings.HasPrefix(line, "Pages inactive:"):
			fmt.Sscanf(line, "Pages inactive: %d", &inactive)
		}
	}
	_, avg, _ := strings.Cut(up, "load averages:")
	var load float64
	if _, err := fmt.Sscan(avg, &load); err != nil || page <= 0 || free+inactive <= 0 {
		return resources{}, fmt.Errorf("cannot read macOS memory or load average")
	}
	return resources{(free + inactive) * page >> 20, load, float64(runtime.NumCPU())}, nil
}
