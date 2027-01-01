// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"crypto/tls"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func engine(t *testing.T, blood bool) coordinator {
	t.Helper()
	home := t.TempDir()
	env := []string{"HOME=" + home, "USERPROFILE=" + home, "MEMRO_HOME=" + home, "MEMRO_WORKSPACE=" + home, "MEMRO_LOCAL_PORT=0", "MEMRO_KEYCHAIN=off", "PATH=" + home, "SystemRoot=" + os.Getenv("SystemRoot"), "TEMP=" + home, "TMP=" + home}
	run := func(bin string, args ...string) *exec.Cmd {
		cmd := exec.Command(bin, args...)
		cmd.Dir = home
		cmd.Env = env
		cmd.Stderr = os.Stderr
		return cmd
	}
	var cmd *exec.Cmd
	if blood {
		bin := os.Getenv("TEAM_BLOOD_BINARY")
		if bin == "" {
			t.Skip("set TEAM_BLOOD_BINARY to exercise standalone Blood")
		}
		if err := run(bin, "--init").Run(); err != nil {
			t.Fatal(err)
		}
		cmd = run(bin, "--offline")
	} else {
		bin := os.Getenv("TEAM_NODE")
		if bin == "" {
			t.Skip("set TEAM_NODE to exercise Node")
		}
		dir := filepath.Join(home, ".memro")
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "local.json"), []byte(`{"enabled":true,"port":0}`), 0600); err != nil {
			t.Fatal(err)
		}
		src, err := filepath.Abs("../cli/src/local.js")
		if err != nil {
			t.Fatal(err)
		}
		cmd = run(bin, "--input-type=module", "-e", `import {pathToFileURL} from "node:url"; const {serve}=await import(pathToFileURL(process.argv.pop())); await serve({port:0,cloud:null})`, src)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { cmd.Wait(); close(done) }()
	t.Cleanup(func() { cmd.Process.Kill(); <-done })
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); {
		select {
		case <-done:
			t.Fatal("coordinator exited")
		case <-time.After(30 * time.Millisecond):
		}
		c, err := local(home)
		if err == nil && c.pid == cmd.Process.Pid {
			if c.addr == "127.0.0.1:47817" {
				t.Fatal("unexpected test port")
			}
			if _, err := c.active(); err != nil {
				t.Fatal("offline proof + active", err)
			}
			return c
		}
	}
	t.Fatal("no isolated coordinator")
	return coordinator{}
}

func fixture(t *testing.T, local coordinator) (*gateway, tls.Certificate, *http.Server) {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	if l.Addr().String() == "127.0.0.1:47817" {
		l.Close()
		t.Fatal("unexpected test port")
	}
	cert, err := identity("127.0.0.1")
	if err != nil {
		l.Close()
		t.Fatal(err)
	}
	g := &gateway{addr: l.Addr().String(), project: "shop", members: map[string]*member{}, now: time.Now, local: local}
	s := g.serveOn(l, cert)
	t.Cleanup(func() { s.Close() })
	return g, cert, s
}
func enroll(t *testing.T, g *gateway, cert tls.Certificate, name string) *client {
	t.Helper()
	device, err := identity("")
	if err != nil {
		t.Fatal(err)
	}
	code, err := g.invite(name, fingerprint(device.Certificate[0]))
	if err != nil {
		t.Fatal(err)
	}
	c, err := connect(g.addr, g.project, device, invitation(g.addr, g.project, cert, code))
	if err != nil {
		t.Fatal(err)
	}
	return c
}
func want(t *testing.T, c *client, action, path, result string) reply {
	t.Helper()
	got, err := c.send(action, path)
	if err != nil || got.Result != result {
		t.Fatalf("%s %s want %s, got %s (%v)", action, path, result, got.Result, err)
	}
	return got
}
func TestNode(t *testing.T)  { exercise(t, engine(t, false)) }
func TestBlood(t *testing.T) { exercise(t, engine(t, true)) }
func exercise(t *testing.T, local coordinator) {
	g, cert, _ := fixture(t, local)
	a, b := enroll(t, g, cert, "ada"), enroll(t, g, cert, "ben")
	var grant struct{ Granted bool }
	if local.call("claim", map[string]string{"resource": "shop/private", "session_id": "private-session", "intent": "private intent"}, &grant) != nil || !grant.Granted {
		t.Fatal("host claim")
	}
	want(t, a, "check", "private", "blocked")
	want(t, a, "claim", "private", "blocked")
	if len(want(t, b, "active", "", "active").Claims) != 0 {
		t.Fatal("exposed local claim")
	}
	path, other := "src", "src/main.go"
	ch := make(chan reply, 1)
	go func() { r, _ := a.send("claim", path); ch <- r }()
	rb, _ := b.send("claim", other)
	ra := <-ch
	if rb.Result == "granted" {
		a, b = b, a
		path, other = other, path
		ra, rb = rb, ra
	}
	if ra.Result != "granted" || rb.Result != "blocked" {
		t.Fatalf("overlap: %s vs %s", ra.Result, rb.Result)
	}
	want(t, a, "check", path, "held")
	want(t, b, "check", other, "blocked")
	want(t, b, "release", path, "not owned")
	rows := want(t, b, "active", "", "active").Claims
	if len(rows) != 1 || rows[0].Path != path || rows[0].Member != ra.Claims[0].Member || rows[0].Until.After(time.Now().Add(61*time.Second)) {
		t.Fatal("wrong public lease")
	}
	want(t, a, "claim", path, "granted")
	want(t, a, "release", path, "released")
	want(t, b, "claim", other, "granted")
	if got, err := g.revoke(want(t, b, "check", other, "held").Claims[0].Member); err != nil || got != "revoked" {
		t.Fatal("failed revoke")
	}
	if _, err := b.send("claim", other); err == nil {
		t.Fatal("revoked device")
	}
	want(t, a, "claim", path, "granted")
}
