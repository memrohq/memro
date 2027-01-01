// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const lifetime = 10 * time.Minute
const maxClaims = 32

var label = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)
var segment = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)

func secret() string {
	var data [32]byte
	rand.Read(data[:])
	return hex.EncodeToString(data[:])
}

func validPath(p string) bool {
	if len(p) > 512 {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if !segment.MatchString(part) || strings.HasSuffix(part, ".") || strings.EqualFold(part, ".git") {
			return false
		}
	}
	return true
}

type operation struct {
	Revision uint64 `json:"revision,omitempty"`
	Ref      string `json:"ref,omitempty"`
	Action   string `json:"action"`
	Path     string `json:"path,omitempty"`
	Seq      uint64 `json:"seq"`
}
type entry struct {
	Path   string    `json:"path"`
	Member string    `json:"member"`
	Until  time.Time `json:"until"`
}
type reply struct {
	BlockedBy *entry  `json:"blocked_by,omitempty"`
	Revision  uint64  `json:"revision,omitempty"`
	View      string  `json:"view,omitempty"`
	Result    string  `json:"result"`
	Claims    []entry `json:"claims,omitempty"`
	Ticket    string  `json:"ticket,omitempty"`
}
type member struct {
	name, session, person string
	ticket                [32]byte
	paired                bool
	failures              int
	until                 time.Time
	seq                   uint64
	leases                map[string]string
}

type gateway struct {
	mu            sync.Mutex
	addr, project string
	local         coordinator
	members       map[string]*member // client certificate fingerprint, approved at the host
	now           func() time.Time
	closed        bool
	locked        bool
	board         *workboard
}

// Only the host terminal can change enrollment. Pair and invite take the
// same lock, so an invitation is either paired or cancelled at this boundary.
func (g *gateway) setLocked(locked bool) (int, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.locked = locked
	cancelled := 0
	if locked {
		now := g.now()
		for fp, m := range g.members {
			if !m.paired {
				if now.Before(m.until) {
					cancelled++
				}
				delete(g.members, fp)
			}
		}
	}
	if locked {
		return cancelled, g.record(nil, "lock", "")
	}
	return cancelled, g.record(nil, "unlock", "")
}

// A paired device may be disconnected. Never display tickets or fingerprints.
func (g *gateway) roster() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.rosterLocked()
}
func (g *gateway) rosterLocked() string {
	state := "invite-only"
	if g.locked {
		state = "locked"
	}
	now := g.now()
	var rows []string
	paired := 0
	for _, m := range g.members {
		if !now.Before(m.until) {
			continue
		}
		status := "invited"
		if m.paired {
			status = "paired"
			paired++
		}
		who := m.name
		if g.board != nil {
			who = m.person + " / " + m.name + " / " + g.board.Plan.People[m.person]
		}
		rows = append(rows, who+"  "+status+"  until "+m.until.UTC().Format(time.RFC3339))
	}
	sort.Strings(rows)
	header := fmt.Sprintf("%s, %d paired, %d invited", state, paired, len(rows)-paired)
	return strings.Join(append([]string{header}, rows...), "\n")
}

func (g *gateway) invite(name, fp string) (string, error) {
	return g.inviteAs(name, fp, "")
}
func (g *gateway) inviteAs(name, fp, person string) (string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.board != nil && (g.board.failed || g.board.Suspended[person] || g.board.Plan.People[person] == "" || name == "host") || g.board == nil && person != "" {
		return "", errors.New("choose a member of this project and a device alias")
	}
	if g.locked {
		return "", errors.New("enrollment locked")
	}
	raw, err := hex.DecodeString(fp)
	if g.closed || !label.MatchString(name) || err != nil || len(raw) != 32 || hex.EncodeToString(raw) != fp {
		return "", errors.New("invalid alias or fingerprint")
	}
	for key, m := range g.members {
		if !g.now().Before(m.until) {
			delete(g.members, key)
			continue
		}
		if key == fp || name == m.name {
			return "", errors.New("already enrolled")
		}
	}
	if len(g.members) >= 16 {
		return "", errors.New("team full")
	}
	code := secret()
	g.members[fp] = &member{name: name, person: person, session: "team:" + secret(), ticket: sha256.Sum256([]byte(code)), until: g.now().Add(lifetime), leases: make(map[string]string)}
	if err := g.record(g.members[fp], "invite", ""); err != nil {
		delete(g.members, fp)
		return "", err
	}
	return code, nil
}

// Invalidate first. A coordinator failure can leave a short blocking lease,
// never an authorization to keep using this gateway.
func (g *gateway) revoke(name string) (string, error) {
	g.mu.Lock()
	var target *member
	var saveErr error
	for fp, m := range g.members {
		if m.name == name {
			target = m
			g.leave(m)
			saveErr = g.record(m, "revoke", "")
			delete(g.members, fp)
			break
		}
	}
	g.mu.Unlock()
	if target == nil {
		return "unknown member", nil
	}
	// Release even if the checkpoint failed. The session is already invalid.
	return g.releaseRevoked([]*member{target}), saveErr
}

func (g *gateway) releaseRevoked(devices []*member) string {
	result := "revoked"
	for _, target := range devices {
		for resource, id := range target.leases {
			if g.local.release(resource, target.session, id) != nil {
				result = "revoked; outstanding claims expire within 60 seconds"
			}
		}
	}
	return result
}

// Remove every current device and pending invitation before releasing claims.
// Restoring the person never reactivates a prior ticket.
func (g *gateway) membership(person string, suspend bool) (string, error) {
	g.mu.Lock()
	if g.board == nil || g.board.Plan.People[person] == "" {
		g.mu.Unlock()
		return "unknown member", nil
	}
	var targets []*member
	action := "restore "
	if suspend {
		action = "suspend "
		g.board.Suspended[person] = true
		for fp, m := range g.members {
			if m.person == person {
				g.leave(m)
				targets = append(targets, m)
				delete(g.members, fp)
			}
		}
	} else {
		delete(g.board.Suspended, person)
	}
	err := g.record(nil, action+person, "")
	g.mu.Unlock()
	if suspend {
		return g.releaseRevoked(targets), err
	}
	return "restored; pair each device again", err
}

func fingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:])
}

func (g *gateway) verify(state tls.ConnectionState) error {
	if len(state.PeerCertificates) != 1 {
		return errors.New("expected one device")
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	m := g.members[fingerprint(state.PeerCertificates[0].Raw)]
	if g.closed || g.board != nil && g.board.failed || m == nil || !g.now().Before(m.until) {
		return errors.New("unpaired device")
	}
	return nil
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	deny := func() { http.Error(w, "denied", http.StatusForbidden) }
	// No browser clients in this protocol. Reject even a same-site Origin.
	if r.TLS == nil || len(r.TLS.PeerCertificates) != 1 || r.Host != g.addr || r.Method != "POST" ||
		r.RequestURI != "/v1/"+g.project || len(r.Header.Values("Origin")) != 0 ||
		len(r.Header.Values("Sec-Fetch-Site")) != 0 || len(r.Header.Values("Authorization")) != 1 ||
		len(r.Header.Values("Content-Type")) != 1 || r.Header.Get("Content-Type") != "application/json" ||
		len(r.TransferEncoding) != 0 || r.ContentLength < 1 || r.ContentLength > 2048 {
		deny()
		return
	}
	auth, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || len(auth) != 64 {
		deny()
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 2048))
	var op operation
	if err != nil || json.Unmarshal(raw, &op) != nil {
		deny()
		return
	}
	// Only the canonical client encoding is accepted, including key order.
	canonical, _ := json.Marshal(op)
	if !bytes.Equal(raw, canonical) {
		deny()
		return
	}
	out, err := g.memberReply(r, auth, op)
	switch err {
	case nil:
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(out)
	case pairNotSaved:
		http.Error(w, pairNotSaved.Error(), http.StatusServiceUnavailable)
	case unavailable:
		http.Error(w, "no confirmed grant", http.StatusServiceUnavailable)
	default:
		deny()
	}
}

// Serialize authorization and state changes, then return a detached snapshot.
// Never hold the membership lock while waiting for a client to read a reply.
func (g *gateway) memberReply(r *http.Request, auth string, op operation) (reply, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	fp := fingerprint(r.TLS.PeerCertificates[0].Raw)
	m := g.members[fp]
	hash := sha256.Sum256([]byte(auth))
	if g.closed || g.board != nil && g.board.failed || m == nil || !g.now().Before(m.until) || r.Context().Err() != nil {
		return reply{}, denied
	}
	if subtle.ConstantTimeCompare(hash[:], m.ticket[:]) != 1 {
		if !m.paired {
			m.failures++
			if m.failures >= 3 {
				delete(g.members, fp)
			}
		}
		return reply{}, denied
	}
	if !m.paired {
		if op != (operation{Action: "pair"}) {
			return reply{}, denied
		}
		// The invitation stays valid until its audit event commits.
		if err := g.record(m, "paired", ""); err != nil {
			if errors.Is(err, pairNotSaved) {
				return reply{}, pairNotSaved
			}
			return reply{}, denied
		}
		out := reply{Result: "paired", Ticket: secret()}
		m.ticket = sha256.Sum256([]byte(out.Ticket))
		m.paired = true
		m.until = g.now().Add(lifetime)
		return out, nil
	}
	if op.Seq != m.seq+1 || op.Action == "pair" {
		return reply{}, denied
	}
	m.seq = op.Seq
	out, err := g.execute(m, op)
	if err != nil || !g.now().Before(m.until) {
		return reply{}, unavailable
	}
	return out, nil
}

func (g *gateway) execute(m *member, op operation) (reply, error) {
	if g.board != nil {
		switch op.Action {
		case "release", "claim":
			return result("use ticket commands")
		case "active", "check":
		default:
			return g.boardCommand(m, op)
		}
	}
	if op.Revision != 0 || op.Ref != "" {
		return result("invalid")
	}
	return g.claimOperation(m, op)
}

// The coordinator starts its TTL after the gateway requests it. Never
// tell a device it can edit past either its session or the actual lease.
func (m *member) editUntil(expires time.Time) time.Time {
	if m.until.Before(expires) {
		return m.until
	}
	return expires
}

// Use the same visibility boundary for active and denied paths. A local
// session, or a grant no longer tracked by this host, stays anonymous.
func (g *gateway) publicClaim(row lease) *entry {
	path, ok := strings.CutPrefix(row.Resource, g.project+"/")
	now := g.now()
	if !ok || !validPath(path) || row.ID == "" || row.Released != "" || !row.Expires.After(now) {
		return nil
	}
	for _, peer := range g.members {
		if peer.paired && peer.session == row.Session && now.Before(peer.until) && peer.leases[row.Resource] == row.ID {
			return &entry{path, peer.name, peer.editUntil(row.Expires)}
		}
	}
	return nil
}

// A denial carries the session but no lease ID. Only consult active for
// a known team holder, then require the original path, session, expiry
// and the exact lease ID the gateway issued. Never retry the claim.
func (g *gateway) deniedBy(session, resource string, expires time.Time) *entry {
	if !expires.After(g.now()) {
		return nil
	}
	for _, peer := range g.members {
		if !peer.paired || peer.session != session || !g.now().Before(peer.until) || peer.leases[resource] == "" {
			continue
		}
		// The outcome is already known. Limit optional I/O under the host lock.
		rows, err := g.local.activeUntil(time.Now().Add(100 * time.Millisecond))
		if err != nil {
			return nil
		}
		for _, row := range rows {
			if row.Resource == resource && row.Session == session && row.Expires.Equal(expires) {
				return g.publicClaim(row)
			}
		}
		break
	}
	return nil
}

func overlaps(a, b string) bool {
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func (g *gateway) claimOperation(m *member, op operation) (reply, error) {
	if op.Action == "active" && op.Path != "" || op.Action != "active" && !validPath(op.Path) {
		return reply{Result: "invalid"}, nil
	}
	resource := g.project + "/" + op.Path
	switch op.Action {
	case "claim":
		if _, held := m.leases[resource]; !held && len(m.leases) >= maxClaims {
			rows, err := g.local.active()
			if err != nil {
				return reply{}, err
			}
			live := make(map[string]string)
			for _, row := range rows {
				if row.Session == m.session && row.ID != "" && m.leases[row.Resource] == row.ID && row.Expires.After(g.now()) {
					live[row.Resource] = row.ID
				}
			}
			m.leases = live
			if len(live) >= maxClaims {
				return reply{Result: "limit"}, nil
			}
		}
		seconds := min(60, int(m.until.Sub(g.now()).Seconds()))
		if seconds < 5 {
			return reply{}, unavailable
		}
		var grant struct {
			Granted  *bool
			Holder   string    `json:"holder_session"`
			Resource string    `json:"holder_resource"`
			ID       string    `json:"lease_id"`
			Expires  time.Time `json:"expires_at"`
		}
		if g.local.call("claim", map[string]any{"resource": resource, "session_id": m.session, "ttl_seconds": seconds}, &grant) != nil || grant.Granted == nil {
			return reply{}, unavailable
		}
		if !*grant.Granted {
			if grant.Resource == "" {
				grant.Resource = resource
			}
			blocked := reply{Result: "blocked"}
			if grant.Holder != m.session && overlaps(grant.Resource, resource) {
				blocked.BlockedBy = g.deniedBy(grant.Holder, grant.Resource, grant.Expires)
			}
			return blocked, nil
		}
		if grant.ID == "" || !grant.Expires.After(g.now()) || grant.Expires.After(g.now().Add(time.Minute)) {
			return reply{}, unavailable
		}
		m.leases[resource] = grant.ID
		return reply{Result: "granted", Claims: []entry{{op.Path, m.name, m.editUntil(grant.Expires)}}}, nil
	case "release":
		id, ok := m.leases[resource]
		if !ok {
			return reply{Result: "not owned"}, nil
		}
		if g.local.release(resource, m.session, id) != nil {
			return reply{}, unavailable
		}
		delete(m.leases, resource)
		return reply{Result: "released"}, nil
	case "active", "check":
		rows, err := g.local.active()
		if err != nil {
			return reply{}, err
		}
		result := reply{Result: "active"}
		if op.Action == "check" {
			result.Result = "unclaimed"
		}
		for _, row := range rows {
			if row.Released != "" || !row.Expires.After(g.now()) {
				continue
			}
			if op.Action == "check" {
				if overlaps(row.Resource, resource) {
					if row.Session != m.session {
						return reply{Result: "blocked", BlockedBy: g.publicClaim(row)}, nil
					}
					if row.Resource == resource && row.ID != "" && row.ID == m.leases[resource] {
						result.Result = "held"
						result.Claims = []entry{{op.Path, m.name, m.editUntil(row.Expires)}}
					}
				}
				continue
			}
			if shared := g.publicClaim(row); shared != nil {
				result.Claims = append(result.Claims, *shared)
			}
		}
		return result, nil
	}
	return reply{Result: "invalid"}, nil
}
