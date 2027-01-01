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
	"strings"
	"testing"
	"time"
)

// The parent kills this host while it owns the board lock, either after
// an acknowledged assignment or between a pairing checkpoint and reply.
func TestBoardWriterHelper(t *testing.T) {
	if os.Getenv("MEMRO_BOARD_TEST_CHILD") != "1" {
		return
	}
	b, release, err := openBoard("login.json", "shop")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if fp := os.Getenv("MEMRO_TEST_PAIR_DEVICE"); fp != "" {
		host, cert, _ := fixture(t, coordinator{})
		host.mu.Lock()
		host.board = b
		host.mu.Unlock()
		code, err := host.inviteAs("tablet", fp, "ada")
		if err != nil {
			t.Fatal(err)
		}
		host.mu.Lock()
		persist := b.persist
		b.persist = func(next boardState) error {
			if err := persist(next); err != nil {
				return err
			}
			if next.History[len(next.History)-1].Action == "paired" {
				fmt.Println("committed")
				var input [1]byte
				os.Stdin.Read(input[:]) // no reply before the parent kills the host
			}
			return nil
		}
		host.mu.Unlock()
		// Private pipe to the test client. Never put the invitation in a log.
		fmt.Println(invitation(host.addr, host.project, cert, code))
		select {}
	}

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

func crashBoardWriter(t *testing.T, file, device string, pair func(string)) {
	t.Helper()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "-test.run=^TestBoardWriterHelper$")
	cmd.Dir = filepath.Dir(file)
	cmd.Env = []string{"MEMRO_BOARD_TEST_CHILD=1", "HOME=" + cmd.Dir, "USERPROFILE=" + cmd.Dir, "MEMRO_HOME=" + cmd.Dir, "SystemRoot=" + os.Getenv("SystemRoot")}
	cmd.Env = append(cmd.Env, "MEMRO_TEST_PAIR_DEVICE="+device)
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
	output := bufio.NewScanner(stdout)
	marker := "assigned"
	if pair != nil {
		if !output.Scan() {
			t.Fatal("no test invitation")
		}
		pair(output.Text())
		marker = "committed"
	}
	if !output.Scan() || output.Text() != marker {
		cancel()
		cmd.Wait()
		t.Fatalf("writer did not reach %s: %v %s", marker, output.Err(), stderr.String())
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

}

func TestBoardWriterCrashRecovery(t *testing.T) {
	file := planFile(t)
	crashBoardWriter(t, file, "", nil)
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

func TestPairCrashBeforeReply(t *testing.T) {
	file := planFile(t)
	device, err := identity("")
	if err != nil {
		t.Fatal(err)
	}
	fp := fingerprint(device.Certificate[0])
	result := make(chan error, 1)
	crashBoardWriter(t, file, fp, func(invite string) {
		addr, _, ok := strings.Cut(invite, "/")
		if !ok || !strings.HasPrefix(addr, "127.0.0.1:") || addr == "127.0.0.1:47817" {
			t.Fatal("expected loopback host")
		}
		go func() {
			_, err := connect(addr, "shop", device, invite)
			result <- err
		}()
	})
	if err := <-result; err != denied {
		t.Fatal("lost reply was mistaken for success or a safe retry", err)
	}
	b, closeBoard, err := openBoard(file, "shop")
	if err != nil {
		t.Fatal(err)
	}
	defer closeBoard()
	if len(b.History) != 2 || b.History[0].Action != "invite" || b.History[1].Action != "paired" ||
		b.History[1].Device != "tablet" || b.History[1].Person != "ada" {
		t.Fatal("lost or repeated pairing checkpoint")
	}
	host, cert, _ := fixture(t, coordinator{})
	host.mu.Lock()
	host.board = b
	host.mu.Unlock()
	if got, err := host.revoke("tablet"); err != nil || got != "unknown member" {
		t.Fatal("previous session was restored", got, err)
	}
	code, err := host.inviteAs("tablet", fp, "ada")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := connect(host.addr, host.project, device, invitation(host.addr, host.project, cert, code)); err != nil {
		t.Fatal("could not pair again after approval", err)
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
