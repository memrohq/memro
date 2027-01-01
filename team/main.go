// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"strings"
	"time"
	"unicode"
)

const usage = "memro-team plan --project ID --goal TEXT --owners A,B --out PLAN | memro-team preview PLAN [--html FILE] | memro-team host --listen PRIVATE_IP:PORT --project ID [--board PLAN]  |  memro-team join --address PRIVATE_IP:PORT --project ID"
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

// Report checkpoint failures synchronously, even if the next input is "quit".
func (g *gateway) enrollmentCommand(out io.Writer, action, alias string) error {
	switch action {
	case "revoke":
		result, err := g.revoke(alias)
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, result)
		return err
	case "lock", "unlock":
		cancelled, err := g.setLocked(action == "lock")
		if err != nil {
			return err
		}
		if action == "lock" {
			if _, err = fmt.Fprintln(out, "Cancelled invitations:", cancelled); err != nil {
				return err
			}
		}
		_, err = fmt.Fprintln(out, g.roster())
		return err
	default:
		return errors.New("unknown enrollment command")
	}
}

func host(a netip.AddrPort, project, boardFile string, scanner *bufio.Scanner) error {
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
	var b *workboard
	if boardFile != "" {
		opened, release, err := openBoard(boardFile, project)
		if err != nil {
			return err
		}
		defer release()
		b = opened
		fmt.Println("Board enabled. Paired members can read project tickets, roles, device aliases, evidence references and recent activity.")
	}
	listener, err := net.Listen("tcp4", a.String())
	if err != nil {
		return err
	}
	g := &gateway{board: b, addr: a.String(), project: project, local: c, members: map[string]*member{}, now: time.Now}
	server := g.serveOn(subnetListener{listener, subnet}, cert)
	defer func() {
		g.mu.Lock()
		g.closed = true
		g.mu.Unlock()
		server.Close()
	}()
	commands := "invite ALIAS DEVICE_FINGERPRINT"
	if b != nil {
		commands = "invite PERSON DEVICE FINGERPRINT | suspend PERSON | restore PERSON | board | coverage | network | activity | assign ID REV PERSON | approve ID REV | changes ID REV | export NEW.html"
	}
	commands += " | members | lock | unlock | revoke ALIAS | quit"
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
			closed := g.closed || b != nil && b.failed
			g.mu.Unlock()
			if closed || network(a.Addr()) != subnet {
				return errors.New("team listener, storage or network unavailable; stopped")
			}
		case line, ok := <-input:
			if !ok || line == "quit" {
				return scanner.Err()
			}
			parts := strings.Fields(line)
			if b != nil {
				if len(parts) == 2 && (parts[0] == "suspend" || parts[0] == "restore") {
					msg, err := g.membership(parts[1], parts[0] == "suspend")
					if err != nil {
						return err
					}
					fmt.Println(msg)
					continue
				}
				if len(parts) == 2 && parts[0] == "export" {
					if err := g.export(parts[1]); err != nil {
						fmt.Println(err)
					} else {
						fmt.Println("Private snapshot written")
					}
					continue
				}
				if op, ok := parseTicket(parts); ok {
					g.mu.Lock()
					out, err := g.boardCommand(nil, op)
					g.mu.Unlock()
					if err != nil {
						return err
					}
					if out.View != "" {
						fmt.Println(out.View)
					} else {
						fmt.Println(out.Result)
					}
					continue
				}
			}
			switch {
			case len(parts) == 1 && parts[0] == "members":
				fmt.Println(g.roster())
			case len(parts) == 1 && (parts[0] == "lock" || parts[0] == "unlock"):
				if err := g.enrollmentCommand(os.Stdout, parts[0], ""); err != nil {
					return err
				}
			case (b == nil && len(parts) == 3 || b != nil && len(parts) == 4) && parts[0] == "invite":
				person := ""
				if b != nil {
					person = parts[1]
				}
				device := parts[len(parts)-2]
				code, err := g.inviteAs(device, parts[len(parts)-1], person)
				if err != nil {
					fmt.Println(err)
					continue
				}
				fmt.Println("Privately give", device, "this single-use invitation (10 minutes):")
				fmt.Println(invitation(g.addr, project, cert, code))
			case len(parts) == 2 && parts[0] == "revoke":
				if err := g.enrollmentCommand(os.Stdout, "revoke", parts[1]); err != nil {
					return err
				}
			default:
				fmt.Println(commands)
			}
		}
	}
}

func join(a netip.AddrPort, project string, scanner *bufio.Scanner, output io.Writer) error {
	device, err := identity("")
	if err != nil {
		return err
	}
	fmt.Fprintln(output, "Give the host this device fingerprint:", fingerprint(device.Certificate[0]))
	fmt.Fprintln(output, "Paste the private invitation from the verified host:")
	if !scanner.Scan() {
		return denied
	}
	invite := strings.TrimSpace(scanner.Text())
	c, err := connect(a.String(), project, device, invite)
	for errors.Is(err, pairNotSaved) {
		fmt.Fprintln(output, "The host could not save the pairing. After the host fixes storage, type retry here or quit and request a new invitation.")
		if !scanner.Scan() || strings.TrimSpace(scanner.Text()) != "retry" {
			return err
		}
		c, err = connect(a.String(), project, device, invite)
	}
	if err != nil {
		return err
	}
	fmt.Fprintln(output, "Paired for 10 minutes. Claim again before expiry to renew. Only a live grant permits edits.")
	const commands = "claim PATH | check PATH | release PATH | active | quit\nFor ticket projects: board | coverage | network | activity | start ID REV [checked] | renew ID REV | pause ID REV | submit ID REV REF | approve ID REV | changes ID REV"
	fmt.Fprintln(output, commands)
	for scanner.Scan() {
		args := strings.Fields(scanner.Text())
		op, ticket := parseTicket(args)
		switch {
		case ticket:
		case len(args) == 1 && args[0] == "quit":
			return nil
		case len(args) == 1 && args[0] == "active":
			op.Action = "active"
		case len(args) == 2 && (args[0] == "claim" || args[0] == "check" || args[0] == "release") && validPath(args[1]):
			op.Action = args[0]
			op.Path = args[1]
		default:
			fmt.Fprintln(output, commands)
			continue
		}
		out, err := c.request(op)
		if err != nil {
			return err
		}
		if out.View != "" {
			if len(out.View) > 512*1024 || strings.IndexFunc(out.View, func(r rune) bool { return r != '\n' && !unicode.IsPrint(r) }) >= 0 {
				return denied
			}
			fmt.Fprintln(output, out.View)
			continue
		}
		out.Ticket = ""
		if err := json.NewEncoder(output).Encode(out); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func run(args []string) error {
	if len(args) > 0 && args[0] == "plan" {
		return planCLI(args[1:])
	}
	if len(args) > 0 && args[0] == "preview" {
		return preview(args[1:])
	}
	if len(args) == 0 || (args[0] != "host" && args[0] != "join") {
		return errors.New(usage)
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	project := flags.String("project", "", "shared project ID")
	var boardFile string
	key := "address"
	if args[0] == "host" {
		flags.StringVar(&boardFile, "board", "", "approve and share a reviewed project plan")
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
		return host(a, *project, boardFile, scanner)
	}
	return join(a, *project, scanner, os.Stdout)
}
func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
