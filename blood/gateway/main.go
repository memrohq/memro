// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	bolt "go.etcd.io/bbolt"
	"golang.org/x/term"
)

const usage = "gateway id | enable INTERFACE IP:PORT PROJECT --share-notes | pair IP:PORT PROJECT HOST_CERT | changes IP:PORT PROJECT AFTER | share IP:PORT PROJECT"
const fields = "All paired devices can read the full history of notes shared in this project, including deleted versions."

func line(in *bufio.Scanner, prompt string) string {
	fmt.Fprintln(os.Stderr, prompt)
	if in.Scan() {
		return strings.TrimSpace(in.Text())
	}
	return ""
}
func confirm(in *bufio.Scanner, fingerprint string) bool {
	return line(in, "Compare both screens. Type the other device's full SHA-256 fingerprint to confirm "+fingerprint) == fingerprint
}

func (a *authority) console(in *bufio.Scanner, cancel context.CancelFunc) {
	defer cancel()
	fmt.Fprintln(os.Stderr, "invite DEVICE_CERT | revoke FINGERPRINT | disable")
	for in.Scan() {
		parts := strings.Fields(in.Text())
		if len(parts) == 0 {
			continue
		}
		switch {
		case len(parts) == 1 && parts[0] == "disable":
			return
		case len(parts) == 2 && parts[0] == "invite":
			cert, err := readPublic(parts[1])
			if err == nil && confirm(in, pin(cert)) {
				code, e := a.invite(cert, pin(cert))
				if e == nil {
					fmt.Fprintln(os.Stderr, "Single-use code (10 minutes):", code)
					continue
				}
			}
		case len(parts) == 2 && parts[0] == "revoke":
			a.revoke(parts[1])
			continue
		}
		fmt.Fprintln(os.Stderr, "Command refused")
	}
}

// An explicit, private directory keeps the journal separate from both
// coordinator profiles. Refuse symlinks and existing shared files.
func openJournal(root, project string) (*bolt.DB, error) {
	if !filepath.IsAbs(root) || !label.MatchString(project) {
		return nil, denied
	}
	root = filepath.Clean(root)
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, unavailable
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, denied
	}
	path := filepath.Join(root, "gateway-"+project+".db")
	if st, e := os.Lstat(path); e == nil {
		if !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 {
			return nil, denied
		}
	} else if !os.IsNotExist(e) {
		return nil, unavailable
	}
	return bolt.Open(path, 0600, &bolt.Options{Timeout: time.Second})
}

func enable(ctx context.Context, id tls.Certificate, args []string, in *bufio.Scanner) error {
	iface, addr, project := args[0], args[1], args[2]
	ap, err := privateEndpoint(addr)
	if err != nil || !assigned(iface, ap.Addr()) {
		return denied
	}
	db, err := openJournal(os.Getenv("MEMRO_GATEWAY_DIR"), project)
	if err != nil {
		return err
	}
	defer db.Close()
	a, err := newAuthority(project, db)
	if err != nil {
		return err
	}
	ln, err := bind(iface, addr, assigned, net.ListenTCP)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	fmt.Fprintln(os.Stderr, fields, "Project:", project)
	fmt.Fprintln(os.Stderr, "Host certificate:", public(id.Leaf), "SHA-256:", pin(id.Leaf))
	go a.console(in, cancel)
	return a.serve(ctx, ln, id, func() bool { return assigned(iface, ap.Addr()) }, time.Second)
}

type enrollment struct {
	Host, Generation string
	CanShare         bool
}

func command(ctx context.Context, args []string, keys vault, in *bufio.Scanner, tty bool) error {
	if len(args) == 0 {
		return errors.New(usage)
	}
	op := args[0]
	switch op {
	case "id":
		if len(args) != 1 {
			return denied
		}
	case "enable":
		if !tty || len(args) != 5 || args[4] != "--share-notes" {
			return denied
		}
	case "pair":
		if !tty || len(args) != 4 {
			return denied
		}
	case "share":
		if !tty || len(args) != 3 {
			return denied
		}
	case "changes":
		if len(args) != 4 {
			return denied
		}
	default:
		return errors.New(usage)
	}
	id, err := identity(keys)
	if err != nil {
		return err
	}
	if op == "id" {
		fmt.Println(public(id.Leaf), pin(id.Leaf))
		return nil
	}
	if op == "enable" {
		return enable(ctx, id, args[1:], in)
	}
	addr, project := args[1], args[2]
	if _, err := privateEndpoint(addr); err != nil || !label.MatchString(project) {
		return denied
	}
	name := "peer-" + addr + "-" + project
	if op == "pair" {
		host, e := readPublic(args[3])
		if e != nil {
			return denied
		}
		fmt.Fprintln(os.Stderr, fields, "Project:", project)
		if !confirm(in, pin(host)) {
			return denied
		}
		code := line(in, "Enter the invitation from the host:")
		if code == "" {
			return denied
		}
		result, e := remote(id, host, addr, request{Action: "pair", Project: project, Code: code})
		if e != nil || result.Enrollment == "" {
			return denied
		}
		data, _ := json.Marshal(enrollment{args[3], result.Enrollment, result.CanShare})
		return keys.set(name, string(data))
	}
	raw, e := keys.get(name)
	var enrolled enrollment
	if e != nil || json.Unmarshal([]byte(raw), &enrolled) != nil || enrolled.Generation == "" {
		return denied
	}
	host, e := readPublic(enrolled.Host)
	if e != nil {
		return denied
	}
	var q request
	if !enrolled.CanShare {
		return denied
	}
	if op == "share" {
		if !in.Scan() || decode(strings.NewReader(in.Text()), &q) != nil || q.Project != "" || q.Enrollment != "" || q.Code != "" || q.After != 0 || (q.Action != "edit" && q.Action != "delete") {
			return denied
		}
		preview, _ := json.Marshal(q)
		if line(in, "Review for "+project+" on "+pin(host)+" "+string(preview)+"\nType share to send this change.") != "share" {
			return denied
		}
	} else {
		cursor, err := strconv.ParseUint(args[3], 10, 64)
		if err != nil {
			return denied
		}
		q = request{Action: "changes", After: cursor}
	}
	q.Project = project
	q.Enrollment = enrolled.Generation
	result, e := remote(id, host, addr, q)
	if e != nil {
		return e
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := command(ctx, os.Args[1:], systemVault{}, bufio.NewScanner(os.Stdin), term.IsTerminal(int(os.Stdin.Fd()))); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
