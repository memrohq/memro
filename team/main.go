// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strings"
	"time"
)

const usage = "memro-team host --listen PRIVATE_IP:PORT --project ID  |  memro-team join --address PRIVATE_IP:PORT --project ID"
const disclosure = "Shared with this team: project ID, alias, relative file/directory path and exclusive claim expiry. Stop editing if disconnected or expired."

func parseAddress(raw string) (netip.AddrPort, error) {
	a, err := netip.ParseAddrPort(raw)
	if err != nil || !a.Addr().Is4() || !a.Addr().IsPrivate() || a.Port() < 1024 || raw != a.String() {
		return netip.AddrPort{}, errors.New("choose an explicit private IPv4 address and port 1024–65535")
	}
	return a, nil
}

func network(ip netip.Addr) netip.Prefix {
	addrs, err := net.InterfaceAddrs()
	if err == nil {
		for _, a := range addrs {
			if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr() == ip {
				return p
			}
		}
	}
	return netip.Prefix{}
}

// Only admit private IPv4 peers on the chosen interface's subnet.
type subnetListener struct {
	net.Listener
	subnet netip.Prefix
}

func (l subnetListener) admits(peer netip.Addr) bool {
	return peer.Is4() && peer.IsPrivate() && l.subnet.Contains(peer)
}
func (l subnetListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		peer := c.RemoteAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()
		if l.admits(peer) {
			return c, nil
		}
		c.Close()
	}
}

func host(a netip.AddrPort, project string, scanner *bufio.Scanner) error {
	subnet := network(a.Addr())
	if !subnet.IsValid() {
		return errors.New("address is not assigned to a local interface")
	}
	home := os.Getenv("MEMRO_HOME")
	if home == "" {
		var err error
		home, err = os.UserHomeDir()
		if err != nil {
			return unavailable
		}
	}
	c, err := local(home)
	if err != nil {
		return unavailable
	}
	if _, err := c.active(); err != nil {
		return unavailable
	}
	cert, err := identity(a.Addr().String())
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp4", a.String())
	if err != nil {
		return err
	}
	g := &gateway{addr: a.String(), project: project, local: c, members: map[string]*member{}, now: time.Now}
	server := g.serveOn(subnetListener{listener, subnet}, cert)
	defer server.Close()
	const commands = "invite ALIAS DEVICE_FINGERPRINT | members | lock | unlock | revoke ALIAS | quit"
	fmt.Println("Hosting", project, "on", a, "—", commands)
	input := make(chan string)
	go func() {
		defer close(input)
		for scanner.Scan() {
			input <- scanner.Text()
		}
	}()
	stop := time.After(24 * time.Hour)
	watch := time.NewTicker(time.Second)
	defer watch.Stop()
	for {
		select {
		case <-stop:
			return errors.New("host certificate expired; start a new session")
		case <-watch.C:
			g.mu.Lock()
			closed := g.closed
			g.mu.Unlock()
			if closed || network(a.Addr()) != subnet {
				return errors.New("team listener or network changed; stopped")
			}
		case line, ok := <-input:
			if !ok || line == "quit" {
				return scanner.Err()
			}
			parts := strings.Fields(line)
			switch {
			case len(parts) == 1 && parts[0] == "members":
				fmt.Println(g.roster())
			case len(parts) == 1 && parts[0] == "lock":
				fmt.Println("Cancelled invitations:", g.setLocked(true))
				fmt.Println(g.roster())
			case len(parts) == 1 && parts[0] == "unlock":
				g.setLocked(false)
				fmt.Println(g.roster())
			case len(parts) == 3 && parts[0] == "invite":
				code, err := g.invite(parts[1], parts[2])
				if err != nil {
					fmt.Println(err)
					continue
				}
				fmt.Println("Privately give", parts[1], "this single-use invitation (10 minutes):")
				fmt.Println(invitation(g.addr, project, cert, code))
			case len(parts) == 2 && parts[0] == "revoke":
				fmt.Println(g.revoke(parts[1]))
			default:
				fmt.Println(commands)
			}
		}
	}
}

func join(a netip.AddrPort, project string, scanner *bufio.Scanner) error {
	device, err := identity("")
	if err != nil {
		return err
	}
	fmt.Println("Give the host this device fingerprint:", fingerprint(device.Certificate[0]))
	fmt.Println("Paste the private invitation from the verified host:")
	if !scanner.Scan() {
		return denied
	}
	c, err := connect(a.String(), project, device, strings.TrimSpace(scanner.Text()))
	if err != nil {
		return err
	}
	fmt.Println("Paired for 10 minutes. Claim again before expiry to renew. Only a live grant permits edits.")
	const commands = "claim PATH | check PATH | release PATH | active | quit"
	fmt.Println(commands)
	for scanner.Scan() {
		args := strings.Fields(scanner.Text())
		path := ""
		switch {
		case len(args) == 1 && args[0] == "quit":
			return nil
		case len(args) == 1 && args[0] == "active":
		case len(args) == 2 && (args[0] == "claim" || args[0] == "check" || args[0] == "release") && validPath(args[1]):
			path = args[1]
		default:
			fmt.Println(commands)
			continue
		}
		out, err := c.send(args[0], path)
		if err != nil {
			return err
		}
		out.Ticket = ""
		if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func run(args []string) error {
	if len(args) == 0 || (args[0] != "host" && args[0] != "join") {
		return errors.New(usage)
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	project := flags.String("project", "", "shared project ID")
	key := "address"
	if args[0] == "host" {
		key = "listen"
	}
	raw := flags.String(key, "", "private IPv4:port")
	if flags.Parse(args[1:]) != nil || flags.NArg() != 0 || !label.MatchString(*project) || *project == "agents" || *project == "plans" {
		return errors.New(usage)
	}
	a, err := parseAddress(*raw)
	if err != nil {
		return err
	}
	fmt.Println(disclosure)
	scanner := bufio.NewScanner(os.Stdin)
	if args[0] == "host" {
		return host(a, *project, scanner)
	}
	return join(a, *project, scanner)
}
func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
