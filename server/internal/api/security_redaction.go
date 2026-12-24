// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
)

const redactedSecret = "[REDACTED]"

var secretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\b(?:memro_sk_[a-z0-9_-]{12,}|github_pat_[a-z0-9_]{20,}|gh[pousr]_[a-z0-9]{20,}|xox[baprs]-[a-z0-9-]{16,}|xapp-[a-z0-9-]{16,}|re_[a-z0-9_]{20,}|rk_(?:live|test)_[a-z0-9]{16,}|ya29\.[a-z0-9_-]{20,}|sk-(?:ant-|proj-)?[a-z0-9_-]{20,}|sk_(?:live|test)_[a-z0-9]{16,}|akia[a-z0-9]{16}|AIza[0-9a-z_-]{35}|npm_[a-z0-9]{36})\b`),
	regexp.MustCompile(`(?i)(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|private[_-]?key)\b\s*[:=]\s*["']?)[^\s,"';]+`),
	regexp.MustCompile(`(?i)(\bbearer\s+)[a-z0-9._~+/-]{12,}={0,2}`),
	regexp.MustCompile(`\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b`),
	regexp.MustCompile(`(?s)-----BEGIN OPENSSH PRIVATE KEY-----.*?-----END OPENSSH PRIVATE KEY-----`),
	regexp.MustCompile(`(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----`),
}

func redactSecretText(text string) string {
	for i, pattern := range secretPatterns {
		if i == 1 || i == 2 {
			text = pattern.ReplaceAllString(text, `${1}`+redactedSecret)
		} else {
			text = pattern.ReplaceAllString(text, redactedSecret)
		}
	}
	return text
}

func redactSecretValue(value any) any {
	switch value := value.(type) {
	case string:
		return redactSecretText(value)
	case json.RawMessage:
		return redactJSONValue(value)
	case map[string]any:
		for key, child := range value {
			if sensitiveSecretField.MatchString(key) {
				value[key] = redactedSecret
			} else {
				value[key] = redactSecretValue(child)
			}
		}
		return value
	case []any:
		for i, child := range value {
			value[i] = redactSecretValue(child)
		}
		return value
	default:
		return value
	}
}

var sensitiveSecretField = regexp.MustCompile(`(?i)^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|github[_-]?token|client[_-]?secret|password|private[_-]?key|secret|token)$`)

func redactJSONValue(raw json.RawMessage) any {
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if decoder.Decode(&value) != nil {
		return redactSecretText(string(raw))
	}
	return redactSecretValue(value)
}

// decodeRedactedJSON protects values before the handler can persist them.
func decodeRedactedJSON(raw []byte, destination any) error {
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return err
	}
	encoded, err := json.Marshal(redactSecretValue(value))
	if err != nil {
		return err
	}
	return decodeJSON(encoded, destination)
}

func writeRedactedJSON(w http.ResponseWriter, status int, value any) {
	if raw, err := json.Marshal(value); err == nil {
		value = redactJSONValue(raw)
	}
	writeJSON(w, status, redactSecretValue(value))
}

func redactAuditText(value string) string { return strings.TrimSpace(redactSecretText(value)) }
