// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package scale_test

import (
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"
)

// Run one foreground recall alongside each wave of unrelated tenants. Release
// everybody together, then drain the wave before starting the next one.
func tenantBursts(t *testing.T, rounds, workers int, fn func(round, worker int) error) {
	t.Helper()
	var samples [4][]time.Duration
	var elapsed time.Duration
	for round := range rounds {
		ready, start := sync.WaitGroup{}, make(chan struct{})
		var done sync.WaitGroup
		durations := make([]time.Duration, workers+1)
		errs := make([]error, workers+1)
		ready.Add(workers + 1)
		done.Add(workers + 1)
		for worker := range workers + 1 {
			go func() {
				defer done.Done()
				ready.Done()
				<-start
				now := time.Now()
				errs[worker] = fn(round, worker)
				durations[worker] = time.Since(now)
			}()
		}
		ready.Wait()
		now := time.Now()
		close(start)
		done.Wait()
		elapsed += time.Since(now)
		for worker, err := range errs {
			if err != nil {
				t.Fatalf("wave %d worker %d: %v", round, worker, err)
			}
			group := worker % 3
			if worker == workers {
				group = 3
			}
			samples[group] = append(samples[group], durations[worker])
		}
	}
	fmt.Printf("BURST waves=%d neighbors_per_wave=%d ops/s=%.1f\n", rounds, workers, float64(rounds*(workers+1))/elapsed.Seconds())
	for i, name := range []string{"recall", "save", "claim", "foreground"} {
		d := samples[i]
		slices.Sort(d)
		fmt.Printf("BURST %s samples=%d p50=%.3f p95=%.3f p99=%.3f ms\n", name, len(d), percentile(d, 50), percentile(d, 95), percentile(d, 99))
	}
}
