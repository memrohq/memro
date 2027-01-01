// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Experimental one-shot Windows transport for the isolated benchmark.
// All policy and hook output come from the Node worker. No data files.
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"io"
	"os"
	"strconv"
	"syscall"
	"time"
	"unsafe"
)

const max = 1024 * 1024

func exchange() bool {
	id := os.Getenv("MEMRO_PROBE_PIPE")
	nonce, err := hex.DecodeString(id)
	if err != nil || len(nonce) != 32 {
		return false
	}
	expected, err := strconv.ParseUint(os.Getenv("MEMRO_PROBE_PID"), 10, 32)
	if err != nil || expected == 0 {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, max+1))
	if err != nil || len(raw) == 0 || len(raw) > max {
		return false
	}

	name, err := syscall.UTF16PtrFromString("\\\\.\\pipe\\memro-bench-" + id)
	if err != nil {
		return false
	}
	// SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS. Verify the worker process
	// before sending the hook payload, including on stale pipe reuse.
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ|syscall.GENERIC_WRITE,
		0, nil, syscall.OPEN_EXISTING, 0x00100000, 0)
	if err != nil {
		return false
	}
	pipe := os.NewFile(uintptr(handle), "memro-bench")
	defer pipe.Close()
	var pid uint32
	query := syscall.NewLazyDLL("kernel32.dll").NewProc("GetNamedPipeServerProcessId")
	ok, _, _ := query.Call(uintptr(handle), uintptr(unsafe.Pointer(&pid)))
	if ok == 0 || uint64(pid) != expected {
		return false
	}
	// The pipe name can be enumerated. Authenticate the client separately.
	key, err := hex.DecodeString(os.Getenv("MEMRO_PROBE_KEY"))
	if err != nil || len(key) != 32 {
		return false
	}
	var msg bytes.Buffer
	msg.Write(key)
	binary.Write(&msg, binary.LittleEndian, uint32(os.Getppid()))
	binary.Write(&msg, binary.LittleEndian, uint32(len(raw)))
	msg.Write(raw)
	if _, err := io.Copy(pipe, &msg); err != nil {
		return false
	}
	var n uint32
	if err := binary.Read(pipe, binary.LittleEndian, &n); err != nil || n > max {
		return false
	}
	response := make([]byte, n)
	if _, err := io.ReadFull(pipe, response); err != nil {
		return false
	}
	_, err = os.Stdout.Write(response)
	return err == nil
}

func main() {
	// A missing worker or broken protocol is a failed measurement.
	// Never register this benchmark client as an unattended production hook.
	timer := time.AfterFunc(9*time.Second, func() { os.Exit(1) })
	defer timer.Stop()
	if !exchange() {
		os.Exit(1)
	}
}
