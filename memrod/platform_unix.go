// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//go:build unix

package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

func lockFile(f *os.File, wait bool) (bool, error) {
	flags := syscall.LOCK_EX
	if !wait {
		flags |= syscall.LOCK_NB
	}
	for {
		err := syscall.Flock(int(f.Fd()), flags)
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		if !wait && errors.Is(err, syscall.EWOULDBLOCK) {
			return false, nil
		}
		return err == nil, err
	}
}

func startTree(cmd *exec.Cmd) (func(bool), error) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	group := -cmd.Process.Pid
	return func(force bool) {
		sig := syscall.SIGINT
		if force {
			sig = syscall.SIGKILL
		}
		_ = syscall.Kill(group, sig)
	}, nil
}
