// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"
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
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE pair_tokens SET expires_at = NOW() - INTERVAL '1 second' WHERE used_at IS NULL`); err != nil {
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
