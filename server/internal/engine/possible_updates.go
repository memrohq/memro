// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"regexp"
	"slices"
	"strings"
	"unicode"
)

const possibleUpdateBasis = "possible_update"
const possibleUpdateConfidence float32 = 0.45

var (
	proseBreak       = regexp.MustCompile(`[.!?;][ \t]+|\r?\n+`)
	titleDate        = regexp.MustCompile(`(?i)^\s*([\w-]+)[^:\r\n]{0,80}\(\d{4}-\d{2}-\d{2}\)\s*:`)
	qualifier        = regexp.MustCompile(`(?:^|[\s,:"])(?:fixture|example|sample|hypothetical|would|might|proposed|if|unapproved|experimental|unchanged)\b|\?|^(?:the\s+)?(?:old|former|historical|draft)\b`)
	trialPurpose     = regexp.MustCompile(`\bfor\s+(?:(?:a|an|the|this)\s+)?(?:[a-z]+\s+){0,2}(?:experiment|benchmark|demo|fixture)\b`)
	decisionCue      = regexp.MustCompile(`\b(?:focus(?:es|ed)?|run(?:s|ning)?|use(?:s|d)?|only|chose|selected|approved|decided|settled|owner|contact|point(?:s|ed)?|targets?|pinned|is|are)\b`)
	oldValuePatterns = []*regexp.Regexp{
		regexp.MustCompile(`\b(?:switched|moved|migrated|shifted|changed|converted)\s+from\s+(.{1,90}?)\s+to\b`),
		regexp.MustCompile(`\breplaced\s+(.{1,90}?)\s+with\b`),
		regexp.MustCompile(`\b(?:instead of|rather than)\s+([^,;]{1,48})`),
		regexp.MustCompile(`\bno longer\s+(?:(?:uses?|runs?|targets?|installs?|supports?)\s+)?([^,;]{1,48})`),
		regexp.MustCompile(`\b(?:focus(?:es|ed)? on|target(?:s|ed)?)\s+[^;]{1,80}?,?\s+not\s+([^,;]{1,48})`),
		regexp.MustCompile(`(?:^|:\s*)([a-z][a-z0-9 .-]{1,30}?)\s+(?:was\s+)?(?:dropped|removed)\b`),
	}
	lexicalFiller = map[string]bool{
		"and": true, "are": true, "but": true, "did": true, "for": true, "from": true, "have": true,
		"has": true, "had": true, "into": true, "new": true, "next": true, "now": true, "old": true, "only": true,
		"out": true, "same": true, "the": true, "that": true, "this": true, "was": true, "were": true,
		"with": true, "project": true, "decision": true, "handoff": true, "update": true,
		"uses": true, "use": true, "run": true, "runs": true, "focus": true, "focuses": true,
		"instead": true, "rather": true, "switched": true, "moved": true, "replaced": true, "changed": true,
	}
)

type decisionEvidence struct {
	scope        string
	known        []decisionClause
	statements   []string
	replacements []priorDecision
}

type priorDecision struct {
	past     []string
	context  []string
	explicit bool
	// A bare removal after a semicolon may still name the preceding subject.
	statement string
}

func withoutParentheses(text string) string {
	level := 0
	var out strings.Builder
	out.Grow(len(text))
	for _, r := range text {
		switch r {
		case '(':
			if level == 0 {
				out.WriteByte(' ')
			}
			level++
		case ')':
			if level > 0 {
				level--
			}
		default:
			if level == 0 {
				out.WriteRune(r)
			}
		}
	}
	return out.String()
}

func evidenceTokens(text string) []string {
	tokens := strings.FieldsFunc(strings.ToLower(text), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '.' && r != '-'
	})
	for i, tok := range tokens {
		tokens[i] = strings.Trim(tok, ".-")
	}
	return slices.DeleteFunc(tokens, func(word string) bool { return word == "" })
}

func evidenceTerms(tokens []string) []string {
	var terms []string
	for _, word := range tokens {
		if len(word) < 3 || lexicalFiller[word] || strings.Trim(word, "0123456789.-") == "" {
			continue
		}
		if len(word) > 4 {
			word = strings.TrimSuffix(word, "s")
		}
		if !slices.Contains(terms, word) {
			terms = append(terms, word)
		}
	}
	return terms
}

func readDecisionEvidence(content string) decisionEvidence {
	var doc decisionEvidence
	if m := titleDate.FindStringSubmatch(content); m != nil {
		doc.scope = strings.ToLower(m[1])
	}
	if len(content) > maxDecisionBytes {
		content = content[:maxDecisionBytes]
		if end := strings.LastIndexAny(content, ".!?;\n"); end >= 0 {
			content = content[:end+1]
		} else {
			return doc
		}
	}
	doc.known = decisionClauses(strings.ReplaceAll(content, "; ", ". "))
	note := withoutParentheses(content)
	parts := proseBreak.FindAllStringIndex(note, maxDecisionSentences)
	if len(parts) < maxDecisionSentences {
		parts = append(parts, []int{len(note), len(note)})
	}
	offset := 0
	previous := ""
	for _, part := range parts {
		stop := part[0]
		if stop < len(note) && note[stop] == '?' {
			stop++
		}
		statement := strings.TrimSpace(strings.ToLower(note[offset:stop]))
		offset = part[1]
		if statement == "" || len(statement) > maxDecisionClause || qualifier.MatchString(statement) || trialPurpose.MatchString(statement) {
			previous = ""
			continue
		}
		doc.statements = append(doc.statements, statement)
		for kind, pattern := range oldValuePatterns {
			m := pattern.FindStringSubmatchIndex(statement)
			if m == nil {
				continue
			}
			// In "Bengaluru + Gurugram" either explicitly removed region
			// can overlap the old decision. Keep other multiword names whole.
			old := statement[m[2]:m[3]]
			context := strings.TrimSpace(statement[:m[0]] + " " + statement[m[1]:])
			if m[0] == 0 && m[2] == 0 && len(evidenceTerms(evidenceTokens(context))) < 2 {
				context = previous + " " + context
			}
			for _, value := range strings.Split(old, "+") {
				words := evidenceTokens(value)
				if len(words) > 0 && len(words) <= 5 {
					doc.replacements = append(doc.replacements, priorDecision{past: words, context: evidenceTerms(evidenceTokens(context)), statement: statement, explicit: kind <= 1})
				}
			}
			break
		}
		previous = statement
	}
	return doc
}

func differentSettings(a, b string) bool {
	left, right := evidenceTokens(a), evidenceTokens(b)
	for _, group := range [][]string{{"staging", "production"}, {"mac", "windows", "linux"}, {"search", "display", "social"}} {
		for _, x := range group {
			if !slices.Contains(left, x) || slices.Contains(right, x) {
				continue
			}
			for _, y := range group {
				if x != y && slices.Contains(right, y) && !slices.Contains(left, y) {
					return true
				}
			}
		}
	}
	return false
}

func possibleDecisionUpdate(older, newer decisionEvidence) bool {
	if compareDecisionClauses(older.known, newer.known) >= 0.7 {
		return true
	}
	for _, replacement := range newer.replacements {
		for _, statement := range older.statements {
			if !decisionCue.MatchString(statement) || differentSettings(statement, replacement.statement) {
				continue
			}
			words := evidenceTokens(statement)
			for i := 0; i+len(replacement.past) <= len(words); i++ {
				if !slices.Equal(words[i:i+len(replacement.past)], replacement.past) {
					continue
				}
				if slices.ContainsFunc(words[max(0, i-3):i], func(word string) bool {
					return word == "not" || word == "never" || word == "without"
				}) {
					continue
				}
				shared := 0
				near := append(slices.Clone(words[max(0, i-18):i]), words[i+len(replacement.past):min(len(words), i+len(replacement.past)+12)]...)
				for _, term := range evidenceTerms(near) {
					if slices.Contains(replacement.context, term) {
						shared++
					}
				}
				if shared >= 2 {
					return true
				}
			}
		}
	}
	return false
}

func possibleUpdateScope(left, right *string, leftTitle, rightTitle string) bool {
	if left != nil && right != nil {
		return *left != "" && *left == *right
	}
	// A named heading supports dated notes from before project IDs existed.
	return leftTitle != "" && leftTitle == rightTitle
}
