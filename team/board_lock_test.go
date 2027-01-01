// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Hold the real board in a separate process. The parent kills this process
// only after the assignment has been acknowledged and while it owns the lock.
func TestBoardWriterHelper(t *testing.T) {
	if os.Getenv("MEMRO_BOARD_TEST_CHILD") != "1" {
		return
	}
	b, release, err := openBoard("login.json", "shop")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	g := gateway{project: "shop", now: time.Now, board: b}
	result, err := g.boardCommand(nil, operation{Action: "assign", Path: "form", Revision: 1, Ref: "ben"})
	if err != nil || result.Revision != 2 {
		t.Fatal(result, err)
	}
	fmt.Println("assigned")
	var input [1]byte
	os.Stdin.Read(input[:])
}

func planFile(t *testing.T) string {
	t.Helper()
	file := filepath.Join(t.TempDir(), "login.json")
	if err := run([]string{"plan", "--project", "shop", "--goal", "Login", "--owners", "ada,ben,cam,dan,eve", "--out", file}); err != nil {
		t.Fatal(err)
	}
	return file
}

func TestBoardWriterCrashRecovery(t *testing.T) {
	file := planFile(t)
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "-test.run=^TestBoardWriterHelper$")
	cmd.Dir = filepath.Dir(file)
	cmd.Env = []string{"MEMRO_BOARD_TEST_CHILD=1", "HOME=" + cmd.Dir, "USERPROFILE=" + cmd.Dir, "MEMRO_HOME=" + cmd.Dir, "SystemRoot=" + os.Getenv("SystemRoot")}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	}()
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || line != "assigned\n" {
		cancel()
		cmd.Wait()
		t.Fatalf("writer did not confirm assignment: %q %v %s", line, err, stderr.String())
	}
	if _, unlock, err := openBoard(file, "shop"); err == nil {
		unlock()
		t.Fatal("second writer admitted while first was alive")
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil || ctx.Err() != nil {
		t.Fatalf("expected abrupt exit: %v %v", err, ctx.Err())
	}

	b, release, err := openBoard(file, "shop")
	if err != nil {
		t.Fatalf("cannot resume after writer death: %v", err)
	}
	defer release()
	if row := b.Rows["form"]; row.Owner != "ben" || row.Revision != 2 || len(b.History) != 1 {
		t.Fatalf("lost acknowledged assignment: %+v, events=%d", row, len(b.History))
	}
	g := gateway{project: "shop", now: time.Now, board: b}
	reply, err := g.boardCommand(nil, operation{Action: "assign", Path: "form", Revision: 1, Ref: "cam"})
	if err != nil || reply.Result != "stale revision" || len(b.History) != 1 {
		t.Fatalf("replayed old assignment: %v %v", reply, err)
	}
}

func TestBoardLockRefusesLegacyAndUnexpectedPaths(t *testing.T) {
	file := planFile(t)
	lock := file + ".lock"
	if err := os.Mkdir(lock, 0700); err != nil {
		t.Fatal(err)
	}
	if _, release, err := openBoard(file, "shop"); err == nil {
		release()
		t.Fatal("ignored old host directory")
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal("legacy lock removed or modified", err)
	}
	if err := os.WriteFile(lock, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, release, err := openBoard(file, "shop"); err == nil {
		release()
		t.Fatal("used unrelated file")
	}
	if data, err := os.ReadFile(lock); err != nil || string(data) != "keep" {
		t.Fatal("altered unrelated file", err)
	}
	if err := os.Remove(lock); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(filepath.Dir(file), "other")
	if err := os.WriteFile(target, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, lock); err == nil {
		if _, release, err := openBoard(file, "shop"); err == nil {
			release()
			t.Fatal("followed symlink")
		}
	}
}

func TestBoardLockSurvivesLateCloseAndFailedLoad(t *testing.T) {
	file := planFile(t)
	state := file + ".state"
	if err := os.WriteFile(state, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, release, err := openBoard(file, "shop"); err == nil {
		release()
		t.Fatal("accepted corrupt checkpoint")
	}
	if err := os.Remove(state); err != nil {
		t.Fatal(err)
	}
	_, first, err := openBoard(file, "shop")
	if err != nil {
		t.Fatal(err)
	}
	first()
	if info, err := os.Lstat(file + ".lock"); err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatal("expected a stable, empty lock file after close", err)
	}
	_, second, err := openBoard(file, "shop")
	if err != nil {
		t.Fatal(err)
	}
	defer second()
	first()
	if _, release, err := openBoard(file, "shop"); err == nil {
		release()
		t.Fatal("late close unlocked the replacement writer")
	}
}
