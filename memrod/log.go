// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Called under queue.lock. Only runtime metadata belongs here, never a
// prompt, command, provider error, credential or transcript.
func (s scheduler) logEvent(t ticket, event string) error {
	line := fmt.Sprintf("%s %s %s %s\n", time.Now().UTC().Format(time.RFC3339), t.ID, t.Adapter, event)
	return appendLog(filepath.Join(s.dir, "memrod.log"), line, s.logBytes, s.keep)
}

func appendLog(path, line string, limit int64, keep int) error {
	if int64(len(line)) > limit {
		return fmt.Errorf("runtime log record exceeds %d bytes", limit)
	}
	info, err := os.Stat(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if info != nil && info.Size()+int64(len(line)) > limit {
		// A previous launch may have used a longer retention period.
		entries, err := os.ReadDir(filepath.Dir(path))
		if err != nil {
			return err
		}
		for _, entry := range entries {
			suffix, ok := strings.CutPrefix(entry.Name(), filepath.Base(path)+".")
			if !ok || entry.IsDir() {
				continue
			}
			if n, err := strconv.Atoi(suffix); err == nil && n > keep && strconv.Itoa(n) == suffix {
				if err := os.Remove(path + "." + suffix); err != nil {
					return err
				}
			}
		}
		if keep == 0 {
			if err := os.Truncate(path, 0); err != nil {
				return err
			}
		}
		for i := keep; i > 0; i-- {
			from := path
			if i > 1 {
				from = fmt.Sprintf("%s.%d", path, i-1)
			}
			if err := os.Rename(from, fmt.Sprintf("%s.%d", path, i)); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = f.WriteString(line)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}
