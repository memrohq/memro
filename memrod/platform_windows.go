// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

var kernel = syscall.NewLazyDLL("kernel32.dll")

func lockFile(f *os.File, wait bool) (bool, error) {
	flags := uintptr(2) // LOCKFILE_EXCLUSIVE_LOCK
	if !wait {
		flags |= 1
	} // LOCKFILE_FAIL_IMMEDIATELY
	// Windows locks also prohibit reads. Lock a byte beyond the ticket.
	pos := syscall.Overlapped{Offset: 1 << 30}
	ok, _, err := kernel.NewProc("LockFileEx").Call(f.Fd(), flags, 0, 1, 0, uintptr(unsafe.Pointer(&pos)))
	if ok == 0 {
		if !wait && err == syscall.Errno(33) {
			return false, nil
		} // ERROR_LOCK_VIOLATION
		return false, err
	}
	return true, nil
}

func sampleHost() (resources, error) {
	var mem struct {
		size, percent    uint32
		total, available uint64
		rest             [5]uint64
	}
	mem.size = uint32(unsafe.Sizeof(mem))
	if ok, _, err := kernel.NewProc("GlobalMemoryStatusEx").Call(uintptr(unsafe.Pointer(&mem))); ok == 0 {
		return resources{}, err
	}
	times := func() (idle, total uint64, err error) {
		var k, u uint64
		ok, _, e := kernel.NewProc("GetSystemTimes").Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&k)), uintptr(unsafe.Pointer(&u)))
		if ok == 0 {
			return 0, 0, e
		}
		return idle, k + u, nil
	}
	i, t, err := times()
	if err != nil {
		return resources{}, err
	}
	time.Sleep(100 * time.Millisecond)
	idle, total, err := times()
	if err != nil {
		return resources{}, err
	}
	if total <= t {
		return resources{}, fmt.Errorf("no CPU sample")
	}
	cores := float64(runtime.NumCPU())
	return resources{int64(mem.available >> 20), cores * (1 - float64(idle-i)/float64(total-t)), cores}, nil
}

// A Windows job contains descendants even when the leader exits. Assign it
// before allowing the suspended agent to spawn any children.
func startTree(cmd *exec.Cmd) (func(bool), error) {
	job, _, err := kernel.NewProc("CreateJobObjectW").Call(0, 0)
	if job == 0 {
		return nil, err
	}
	defer func() {
		if job != 0 {
			syscall.CloseHandle(syscall.Handle(job))
		}
	}()
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 4} // CREATE_SUSPENDED
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	attach := func() error {
		const rights = 0x100 | 0x800 | 1 // SET_QUOTA, SUSPEND_RESUME, TERMINATE
		h, err := syscall.OpenProcess(rights, false, uint32(cmd.Process.Pid))
		if err != nil {
			return err
		}
		defer syscall.CloseHandle(h)
		if ok, _, err := kernel.NewProc("AssignProcessToJobObject").Call(job, uintptr(h)); ok == 0 {
			return err
		}
		resume := syscall.NewLazyDLL("ntdll.dll").NewProc("NtResumeProcess")
		if err := resume.Find(); err != nil {
			return err
		}
		if status, _, _ := resume.Call(uintptr(h)); status != 0 {
			return fmt.Errorf("NtResumeProcess: %#x", status)
		}
		return nil
	}
	if err := attach(); err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		return nil, err
	}
	h := job
	job = 0
	return func(force bool) {
		if force {
			kernel.NewProc("TerminateJobObject").Call(h, 1)
			syscall.CloseHandle(syscall.Handle(h))
		}
	}, nil
}
