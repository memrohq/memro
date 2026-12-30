// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/store"
)

// QR pairing (#352): only a signed-in session creates a code; the phone gets
// its own working session once, and the screen sees it connected.
func TestPairPhoneByQRToken(t *testing.T) {
	e := setup(t)
	email := fmt.Sprintf("pair-%d@example.com", time.Now().UnixNano())
	a, session := e.dashboardSession(email)

	if code, _ := e.do(&a, "key", "POST", "/auth/pair", nil, nil); code != http.StatusForbidden {
		t.Fatalf("an API key created a pairing code: %d", code)
	}
	code, body := e.do(nil, "", "POST", "/auth/pair", nil, bearer(session))
	var pair struct {
		Token     string    `json:"token"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	if code != http.StatusOK || json.Unmarshal(body, &pair) != nil || pair.Token == "" || time.Until(pair.ExpiresAt) > 3*time.Minute {
		t.Fatalf("create = %d %s", code, body)
	}
	status := func() (bool, string) {
		code, body := e.do(nil, "", "POST", "/auth/pair/status", j(map[string]string{"token": pair.Token}), bearer(session))
		var s struct {
			Used       bool   `json:"used"`
			DeviceName string `json:"device_name"`
		}
		if code != http.StatusOK || json.Unmarshal(body, &s) != nil {
			t.Fatalf("status = %d %s", code, body)
		}
		return s.Used, s.DeviceName
	}
	if used, _ := status(); used {
		t.Fatal("unused code reported as used")
	}

	code, body = e.do(nil, "", "POST", "/auth/pair/redeem", j(map[string]string{"token": pair.Token, "device_name": "Subal's iPhone"}), nil)
	var phone struct {
		Token string `json:"token"`
		Email string `json:"email"`
	}
	if code != http.StatusOK || json.Unmarshal(body, &phone) != nil || phone.Token == "" || phone.Token == session || phone.Email != email {
		t.Fatalf("redeem = %d %s", code, body)
	}
	if code, body := e.do(nil, "", "GET", "/auth/whoami", nil, bearer(phone.Token)); code != http.StatusOK {
		t.Fatalf("the phone's session doesn't work: %d %s", code, body)
	}
	if used, device := status(); !used || device != "Subal's iPhone" {
		t.Fatalf("status after redeem: used=%v device=%q", used, device)
	}
	if code, _ := e.do(nil, "", "POST", "/auth/pair/redeem", j(map[string]string{"token": pair.Token}), nil); code != http.StatusUnauthorized {
		t.Fatalf("a used code redeemed again: %d", code)
	}
	if code, _ := e.do(nil, "", "POST", "/auth/pair/redeem", j(map[string]string{"token": "not-a-token"}), nil); code != http.StatusUnauthorized {
		t.Fatalf("an unknown code redeemed: %d", code)
	}

	// Expired codes don't redeem.
	_, body = e.do(nil, "", "POST", "/auth/pair", nil, bearer(session))
	_ = json.Unmarshal(body, &pair)
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE pair_tokens SET expires_at = NOW() - INTERVAL '1 second' WHERE token_hash=$1 AND used_at IS NULL`, auth.HashToken(pair.Token)); err != nil {
		t.Fatal(err)
	}
	if code, _ := e.do(nil, "", "POST", "/auth/pair/redeem", j(map[string]string{"token": pair.Token}), nil); code != http.StatusUnauthorized {
		t.Fatalf("an expired code redeemed: %d", code)
	}

	var audits int
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT count(*) FROM audit_log WHERE action IN ('device.pair', 'device.pair_create')`).Scan(&audits); err != nil || audits < 3 {
		t.Fatalf("audit rows = %d, %v", audits, err)
	}
}

func (e *env) newPairCode(session string) string {
	e.t.Helper()
	code, body := e.do(nil, "", "POST", "/auth/pair", nil, bearer(session))
	var qr struct{ Token string }
	if code != 200 || json.Unmarshal(body, &qr) != nil || qr.Token == "" {
		e.t.Fatalf("create pairing code: %d", code)
	}
	return qr.Token
}

func (e *env) pairPhone(qr, name string, want int) string {
	e.t.Helper()
	code, body := e.do(nil, "", "POST", "/auth/pair/redeem", j(map[string]string{"token": qr, "device_name": name}), nil)
	if code != want {
		e.t.Fatalf("redeem: status %d, want %d", code, want)
	}
	var phone struct{ Token string }
	if want == 200 && (json.Unmarshal(body, &phone) != nil || phone.Token == "") {
		e.t.Fatal("missing phone session")
	}
	return phone.Token
}

func (e *env) pairedDevices(session string) []store.PairedDevice {
	e.t.Helper()
	code, body := e.do(nil, "", "GET", "/auth/pair/devices", nil, bearer(session))
	var result struct {
		Devices []store.PairedDevice `json:"devices"`
	}
	if code != 200 || json.Unmarshal(body, &result) != nil || result.Devices == nil {
		e.t.Fatalf("device list: expected an array, status %d", code)
	}
	if strings.Contains(string(body), "token") || strings.Contains(string(body), session) || strings.Contains(string(body), auth.HashToken(session)) {
		e.t.Fatal("response included a credential field")
	}
	return result.Devices
}

func TestPairedDevicesRevokeOnlyOneLivePhone(t *testing.T) {
	e := setup(t)
	_, desktop := e.dashboardSession(uniqueEmail("pair-owner"))
	_, other := e.dashboardSession(uniqueEmail("pair-other"))
	key := e.createKey(desktop)
	first := e.pairPhone(e.newPairCode(desktop), "  Phone  ", 200)
	second := e.pairPhone(e.newPairCode(desktop), "Phone", 200)
	spare := e.newPairCode(first)
	phones := e.pairedDevices(first)
	if len(phones) != 2 || phones[0].ID == phones[1].ID || phones[0].PairedAt.Before(phones[1].PairedAt) {
		t.Fatal("expected two separate phone sessions, newest first")
	}
	var target uuid.UUID
	for _, p := range phones {
		if p.ID == uuid.Nil || p.DeviceName != "Phone" || p.PairedAt.IsZero() || !p.ExpiresAt.After(p.PairedAt) {
			t.Fatalf("invalid metadata: %+v", p)
		}
		if p.Current {
			if target != uuid.Nil {
				t.Fatal("more than one current session")
			}
			target = p.ID
		}
	}
	if target == uuid.Nil || len(e.pairedDevices(other)) != 0 {
		t.Fatal("incorrect device ownership")
	}
	for _, p := range e.pairedDevices(desktop) {
		if p.Current {
			t.Fatal("desktop marked as a phone")
		}
	}
	const list = "/auth/pair/devices"
	path := list + "/" + target.String()
	check := func(session, method, route string, want int) {
		t.Helper()
		code, body := e.do(nil, "", method, route, nil, bearer(session))
		e.must(want, code, body, method+" "+route)
	}
	check(key, "GET", list, 403)
	check(key, "DELETE", path, 403)
	check(other, "DELETE", path, 404)
	check(desktop, "DELETE", list+"/invalid", 400)
	base, err := e.st.GetSessionByTokenHash(t.Context(), auth.HashToken(desktop))
	if err != nil || base == nil {
		t.Fatalf("desktop: %v", err)
	}
	check(desktop, "DELETE", list+"/"+base.ID.String(), 404)
	check(first, "GET", "/auth/whoami", 200) // populate the credential cache
	check(desktop, "DELETE", path, 204)
	check(first, "GET", "/auth/whoami", 401)
	check(desktop, "DELETE", path, 404)
	check(second, "GET", "/auth/whoami", 200)
	e.pairPhone(spare, "stale", 401)
	if remaining := e.pairedDevices(desktop); len(remaining) != 1 || remaining[0].ID == target {
		t.Fatal("revocation affected the wrong session")
	}
	var audits int
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT COUNT(*) FROM audit_log WHERE action='device.pair_revoke' AND resource_id=$1`, target.String()).Scan(&audits); err != nil || audits != 1 {
		t.Fatalf("revocation audits %d: %v", audits, err)
	}
	check(second, "DELETE", "/auth/logout", 200)
	if len(e.pairedDevices(desktop)) != 0 {
		t.Fatal("logged-out phone still visible")
	}
}

func TestPairedDevicesIssuerLogoutAndExpiry(t *testing.T) {
	e := setup(t)
	_, desktop := e.dashboardSession(uniqueEmail("pair-expire"))
	phone := e.pairPhone(e.newPairCode(desktop), "  ", 200)
	spare := e.newPairCode(desktop)
	code, body := e.do(nil, "", "DELETE", "/auth/logout", nil, bearer(desktop))
	e.must(200, code, body, "logout")
	e.pairPhone(spare, "late", 401)
	devices := e.pairedDevices(phone)
	if len(devices) != 1 || devices[0].DeviceName != "phone" || !devices[0].Current {
		t.Fatal("issued session should survive issuer logout")
	}
	other := e.pairPhone(e.newPairCode(phone), "Second", 200)
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE sessions SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1`, devices[0].ID); err != nil {
		t.Fatal(err)
	}
	if remaining := e.pairedDevices(other); len(remaining) != 1 || !remaining[0].Current {
		t.Fatal("expired phone still visible")
	}
	code, body = e.do(nil, "", "DELETE", "/auth/pair/devices/"+devices[0].ID.String(), nil, bearer(other))
	e.must(404, code, body, "expired device")
}

func TestPairSessionCreationRollsBackAndRedeemsOnce(t *testing.T) {
	e := setup(t)
	_, desktop := e.dashboardSession(uniqueEmail("pair-atomic"))
	qr := e.newPairCode(desktop)
	// Reuse an existing token hash to make the session insert fail.
	redeem := func(hash string) (*store.PairOwner, error) {
		return e.st.RedeemPairToken(t.Context(), auth.HashToken(qr), "Phone", hash, time.Now().Add(time.Hour))
	}
	if _, err := redeem(auth.HashToken(desktop)); err == nil {
		t.Fatal("expected duplicate session hash to fail")
	}
	code, body := e.do(nil, "", "POST", "/auth/pair/status", j(map[string]string{"token": qr}), bearer(desktop))
	var status struct{ Used bool }
	if code != 200 || json.Unmarshal(body, &status) != nil || status.Used {
		t.Fatal("failed session was reported connected")
	}
	type result struct {
		owner *store.PairOwner
		err   error
	}
	results := make(chan result, 4)
	for i := 0; i < cap(results); i++ {
		_, hash, err := auth.NewSessionToken()
		if err != nil {
			t.Fatal(err)
		}
		go func() { o, err := redeem(hash); results <- result{o, err} }()
	}
	winners := 0
	for i := 0; i < cap(results); i++ {
		r := <-results
		if r.err != nil {
			t.Error(r.err)
		}
		if r.owner != nil {
			winners++
		}
	}
	if winners != 1 || len(e.pairedDevices(desktop)) != 1 {
		t.Fatalf("redeemed %d times", winners)
	}
}

func TestPairIssuerMustStillBeActive(t *testing.T) {
	e := setup(t)
	_, desktop := e.dashboardSession(uniqueEmail("pair-validity"))
	ctx := t.Context()
	base, err := e.st.GetSessionByTokenHash(ctx, auth.HashToken(desktop))
	if err != nil || base == nil {
		t.Fatalf("desktop session: %v", err)
	}
	qr := e.newPairCode(desktop)
	if ok, err := e.st.SetSuspended(ctx, "user", base.UserID, true, "test"); err != nil || !ok {
		t.Fatalf("suspend: %v", err)
	}
	e.pairPhone(qr, "suspended", 403)
	if ok, err := e.st.SetSuspended(ctx, "user", base.UserID, false, ""); err != nil || !ok {
		t.Fatalf("unsuspend: %v", err)
	}
	if _, err := e.st.Pool.Exec(ctx, `UPDATE sessions SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1`, base.ID); err != nil {
		t.Fatal(err)
	}
	e.pairPhone(qr, "expired", 401)
	// The server may still cache the issuer. It must not mint another code.
	if code, _ := e.do(nil, "", "POST", "/auth/pair", nil, bearer(desktop)); code != 401 {
		t.Fatalf("expired issuer created a code: %d", code)
	}
}
