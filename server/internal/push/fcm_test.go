// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package push

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFCMSendsAndCachesTokenAndReportsUnregistered(t *testing.T) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	der, _ := x509.MarshalPKCS8PrivateKey(key)
	tokens, sends := 0, 0
	var last map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			tokens++
			_ = r.ParseForm()
			if r.Form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" || strings.Count(r.Form.Get("assertion"), ".") != 2 {
				t.Errorf("bad token request: %v", r.Form)
			}
			_, _ = io.WriteString(w, `{"access_token":"at","expires_in":3600}`)
		case "/send":
			sends++
			if r.Header.Get("Authorization") != "Bearer at" {
				t.Errorf("auth = %q", r.Header.Get("Authorization"))
			}
			_ = json.NewDecoder(r.Body).Decode(&last)
			if strings.Contains(last["message"].(map[string]any)["token"].(string), "gone") {
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}`)
			}
		}
	}))
	defer srv.Close()

	sa, _ := json.Marshal(map[string]string{
		"project_id": "p", "client_email": "a@p.iam.gserviceaccount.com", "token_uri": srv.URL + "/token",
		"private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})),
	})
	f, err := NewFCM(string(sa))
	if err != nil {
		t.Fatal(err)
	}
	f.sendURL = srv.URL + "/send"
	ctx := context.Background()
	if err := f.Send(ctx, "phone-1", "agent is waiting", "fix tests", map[string]string{"session": "s1"}); err != nil {
		t.Fatal(err)
	}
	if got := last["message"].(map[string]any)["notification"].(map[string]any)["title"]; got != "agent is waiting" {
		t.Fatalf("title = %v", got)
	}
	aps := func() map[string]any {
		return last["message"].(map[string]any)["apns"].(map[string]any)["payload"].(map[string]any)["aps"].(map[string]any)
	}
	if _, ok := aps()["category"]; ok {
		t.Fatal("a plain wait gets no buttons")
	}
	if err := f.Send(ctx, "phone-1", "agent is waiting", "Approve: npm test", map[string]string{"session": "s1", "category": "MEMRO_APPROVAL"}); err != nil {
		t.Fatal(err)
	}
	if aps()["category"] != "MEMRO_APPROVAL" {
		t.Fatalf("aps = %v, want the approval category", aps())
	}
	if err := f.Send(ctx, "phone-gone", "t", "b", nil); !errors.Is(err, ErrUnregistered) {
		t.Fatalf("removed app: err = %v, want ErrUnregistered", err)
	}
	if tokens != 1 || sends != 3 {
		t.Fatalf("token requests = %d (want 1, cached), sends = %d", tokens, sends)
	}
}

func TestNewFCMRejectsIncompleteAccount(t *testing.T) {
	if _, err := NewFCM(`{"project_id":"p"}`); err == nil {
		t.Fatal("want an error for a key file without client_email and private_key")
	}
}

func TestFCMFromMetadataUsesTheVMsTokenWithoutAKey(t *testing.T) {
	tokens := 0
	var auth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			tokens++
			if r.Method != http.MethodGet || r.Header.Get("Metadata-Flavor") != "Google" {
				t.Errorf("metadata request: %s %v", r.Method, r.Header)
			}
			_, _ = io.WriteString(w, `{"access_token":"vm-token","expires_in":3600,"token_type":"Bearer"}`)
		case "/send":
			auth = r.Header.Get("Authorization")
		}
	}))
	defer srv.Close()
	f := NewFCMFromMetadata("memro-co")
	if !strings.HasSuffix(f.sendURL, "/projects/memro-co/messages:send") {
		t.Fatalf("send URL = %s", f.sendURL)
	}
	f.tokenURI, f.sendURL = srv.URL+"/token", srv.URL+"/send"
	for range 2 {
		if err := f.Send(context.Background(), "phone-1", "t", "b", nil); err != nil {
			t.Fatal(err)
		}
	}
	if auth != "Bearer vm-token" || tokens != 1 {
		t.Fatalf("auth = %q, token requests = %d (want 1, cached)", auth, tokens)
	}
}
