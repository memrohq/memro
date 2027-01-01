// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"os"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func lockBoardFile(name string) (*os.File, error) {
	path, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	handle, err := syscall.CreateFile(path, syscall.GENERIC_READ|syscall.GENERIC_WRITE,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_ALWAYS,
		syscall.FILE_ATTRIBUTE_NORMAL|syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	// As in memrod, take a non-blocking exclusive byte-range lock. The
	// range can extend past EOF, so the lock file stays empty.
	const exclusive, failImmediately = 2, 1
	var pos syscall.Overlapped
	ok, _, err := lockFileEx.Call(uintptr(handle), exclusive|failImmediately, 0, 1, 0, uintptr(unsafe.Pointer(&pos)))
	if ok == 0 {
		syscall.CloseHandle(handle)
		return nil, err
	}
	return os.NewFile(uintptr(handle), name), nil
}
