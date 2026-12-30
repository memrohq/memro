// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package push sends phone notifications through Firebase Cloud Messaging
// (HTTP v1), which reaches Android directly and iPhones through APNs.
package push

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// ErrUnregistered means the token no longer reaches a phone (the app was
// removed or signed out), so it should be forgotten.
var ErrUnregistered = errors.New("push token is no longer registered")

// FCM sends with a Firebase service account.
type FCM struct {
	projectID, email, tokenURI string
	sendURL                    string
	key                        *rsa.PrivateKey
	client                     *http.Client

	mu      sync.Mutex
	access  string
	expires time.Time
}

// NewFCM reads a service account key file's JSON (Firebase console → Project
// settings → Service accounts → Generate new private key).
func NewFCM(serviceAccountJSON string) (*FCM, error) {
	var sa struct {
		ProjectID   string `json:"project_id"`
		ClientEmail string `json:"client_email"`
		PrivateKey  string `json:"private_key"`
		TokenURI    string `json:"token_uri"`
	}
	if err := json.Unmarshal([]byte(serviceAccountJSON), &sa); err != nil {
		return nil, fmt.Errorf("service account JSON: %w", err)
	}
	if sa.ProjectID == "" || sa.ClientEmail == "" || sa.PrivateKey == "" {
		return nil, errors.New("service account JSON needs project_id, client_email and private_key")
	}
	block, _ := pem.Decode([]byte(sa.PrivateKey))
	if block == nil {
		return nil, errors.New("service account private_key is not PEM")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("service account private_key: %w", err)
	}
	key, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return nil, errors.New("service account private_key is not RSA")
	}
	if sa.TokenURI == "" {
		sa.TokenURI = "https://oauth2.googleapis.com/token"
	}
	return &FCM{
		projectID: sa.ProjectID, email: sa.ClientEmail, tokenURI: sa.TokenURI, key: key,
		sendURL: "https://fcm.googleapis.com/v1/projects/" + url.PathEscape(sa.ProjectID) + "/messages:send",
		client:  &http.Client{Timeout: 10 * time.Second},
	}, nil
}

// accessToken returns an OAuth token for FCM, cached until five minutes
// before it expires (Google issues them for an hour).
// metadataTokenURL is where a Google Cloud VM gets its service account's tokens.
const metadataTokenURL = "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token"

// NewFCMFromMetadata sends as the Google Cloud VM's own service account, which
// needs permission to send FCM messages in projectID. No key file is involved.
func NewFCMFromMetadata(projectID string) *FCM {
	return &FCM{
		projectID: projectID, tokenURI: metadataTokenURL,
		sendURL: "https://fcm.googleapis.com/v1/projects/" + url.PathEscape(projectID) + "/messages:send",
		client:  &http.Client{Timeout: 10 * time.Second},
	}
}

func (f *FCM) accessToken(ctx context.Context) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.access != "" && time.Until(f.expires) > 5*time.Minute {
		return f.access, nil
	}
	now := time.Now()
	if f.key == nil {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.tokenURI, nil)
		if err != nil {
			return "", err
		}
		req.Header.Set("Metadata-Flavor", "Google")
		return f.exchange(req, now)
	}
	enc := base64.RawURLEncoding
	header := enc.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, _ := json.Marshal(map[string]any{
		"iss": f.email, "scope": "https://www.googleapis.com/auth/firebase.messaging",
		"aud": f.tokenURI, "iat": now.Unix(), "exp": now.Add(time.Hour).Unix(),
	})
	signing := header + "." + enc.EncodeToString(claims)
	sum := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, f.key, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {signing + "." + enc.EncodeToString(sig)}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, f.tokenURI, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return f.exchange(req, now)
}

// exchange makes a token request and keeps the token until shortly before it expires.
func (f *FCM) exchange(req *http.Request, now time.Time) (string, error) {
	res, err := f.client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	var tok struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if res.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 1024))
		return "", fmt.Errorf("FCM token: %d %s", res.StatusCode, b)
	}
	if err := json.NewDecoder(res.Body).Decode(&tok); err != nil || tok.AccessToken == "" {
		return "", fmt.Errorf("FCM token: bad response")
	}
	f.access, f.expires = tok.AccessToken, now.Add(time.Duration(tok.ExpiresIn)*time.Second)
	return f.access, nil
}

// Send delivers one notification to one phone.
func (f *FCM) Send(ctx context.Context, token, title, body string, data map[string]string) error {
	access, err := f.accessToken(ctx)
	if err != nil {
		return err
	}
	aps := map[string]string{"sound": "default"}
	// data["category"] picks the iOS buttons shown on the notification (Approve, Deny).
	if category := data["category"]; category != "" {
		aps["category"] = category
	}
	msg, _ := json.Marshal(map[string]any{"message": map[string]any{
		"token":        token,
		"notification": map[string]string{"title": title, "body": body},
		"data":         data,
		"apns":         map[string]any{"payload": map[string]any{"aps": aps}},
	}})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, f.sendURL, bytes.NewReader(msg))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+access)
	req.Header.Set("Content-Type", "application/json")
	res, err := f.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusOK {
		return nil
	}
	b, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
	// FCM answers 404 UNREGISTERED for a removed app, 400 INVALID_ARGUMENT for a malformed token.
	if res.StatusCode == http.StatusNotFound || (res.StatusCode == http.StatusBadRequest && bytes.Contains(b, []byte("registration token"))) {
		return ErrUnregistered
	}
	return fmt.Errorf("FCM send: %d %s", res.StatusCode, b)
}
