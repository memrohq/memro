// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import "encoding/json"

// trustLevel is how far the server can trust who an agent says it is (ADR
// 0055), from the credential the request used, never from what it sends:
//   - person: a signed-in person, not an agent;
//   - isolated: a Cloud run token, issued to a sandboxed hosted worker;
//   - authenticated: a launcher's agent token (#498), with a session name the
//     server chose; another agent on the same OS user could still steal it;
//   - declared: a shared API key or signed key, with a name the agent chose.
func trustLevel(a Agent) string {
	switch {
	case a.Via == "session":
		return "person"
	case a.Via == "workspace_run":
		return "isolated"
	case a.AgentToken != nil:
		return "authenticated"
	default:
		return "declared"
	}
}

// withTrust sets the status's trust field to the server's own value, replacing
// whatever the client put there. Other fields are kept byte for byte. A status
// that isn't a JSON object has no trust field and is kept.
func withTrust(status json.RawMessage, level string) json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(status, &fields) != nil || fields == nil {
		return status
	}
	fields["trust"], _ = json.Marshal(level)
	out, err := json.Marshal(fields)
	if err != nil {
		return nil // never keep a client-written trust
	}
	return out
}

// withoutTrust removes a trust field from a status the server can't verify:
// one relayed by a machine's local coordinator in a sync batch, which carries
// whatever each agent wrote (Codex on #534). The board then shows no badge.
func withoutTrust(status json.RawMessage) json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(status, &fields) != nil || fields == nil {
		return status
	}
	if _, ok := fields["trust"]; !ok {
		return status
	}
	delete(fields, "trust")
	out, err := json.Marshal(fields)
	if err != nil {
		return nil // never keep a client-written trust
	}
	return out
}
