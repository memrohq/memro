// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"regexp"
	"strings"
)

const (
	maxDecisionBytes     = 8192
	maxDecisionSentences = 16
	maxDecisionClause    = 384
)

var (
	decisionBoundary = regexp.MustCompile(`[.!?][ \t]+|\r?\n+`)
	decisionHeading  = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}(?:\s*[:–—-]\s*|\s+)`)
	nonAssertion     = regexp.MustCompile(`\b(?:if|might|may|could|would|proposed|example|hypothetical|previously|historical)\b|^(?:old|former|draft) `)
	onlyDestination  = regexp.MustCompile(`^(.{3,80}?)\s+(?:run|runs|running)\s+(?:in\s+)?([a-z][a-z -]{1,45}?)\s+only$`)
	droppedValue     = regexp.MustCompile(`^(.{3,80}?)\s*:\s*([a-z][a-z -]{1,45}?)\s+(?:was\s+)?(?:dropped|removed)(?:\s+in favor of [a-z][a-z ,'-]{1,80})?$`)
	dropsValue       = regexp.MustCompile(`^(.{3,80}?)\s+(?:dropped|removed)\s+([a-z][a-z -]{1,45}?)(?:\s+in favor of [a-z][a-z ,'-]{1,80})?$`)
)

type decisionClause struct {
	raw                                string
	slots                              []factSlot
	change, timeOrPlace, only, dropped []string
}

// Only bounded declarative clauses enter the long-memory comparison. Keeping
// sentence boundaries avoids treating the tail of a paragraph as a slot value.
func decisionClauses(content string) []decisionClause {
	if len(content) > maxDecisionBytes {
		content = content[:maxDecisionBytes]
		if end := strings.LastIndexAny(content, ".!?\n"); end >= 0 {
			content = content[:end+1]
		} else {
			return nil
		}
	}
	// Keep the terminal punctuation so a question cannot become a fact.
	// Code examples can contain natural-language text that looks like a fact.
	if strings.Contains(content, "\x60\x60\x60") || strings.Contains(content, "~~~") {
		return nil
	}
	ends := decisionBoundary.FindAllStringIndex(content, maxDecisionSentences)
	if len(ends) < maxDecisionSentences {
		ends = append(ends, []int{len(content), len(content)})
	}
	var out []decisionClause
	start := 0
	for _, end := range ends {
		stop := end[0]
		if stop < len(content) && strings.ContainsRune(".!?", rune(content[stop])) {
			stop++
		}
		raw := decisionHeading.ReplaceAllString(strings.TrimSpace(content[start:stop]), "")
		start = end[1]
		text := cleanText(raw)
		if text == "" || len(text) > maxDecisionClause || strings.ContainsAny(raw, "\x60\"?;>\n") || nonAssertion.MatchString(text) {
			continue
		}
		clause := decisionClause{raw: raw, change: reChange.FindStringSubmatch(text),
			timeOrPlace: reWhereWhen.FindStringSubmatch(text), only: onlyDestination.FindStringSubmatch(text),
			dropped: droppedValue.FindStringSubmatch(text)}
		if clause.dropped == nil {
			clause.dropped = dropsValue.FindStringSubmatch(text)
		}
		// Restrict paragraph slot comparison to short values and explicit
		// subjects. Observations with qualifiers or lists are ambiguous.
		if clause.dropped == nil && clause.change == nil && clause.timeOrPlace == nil {
			for _, slot := range factSlots(text) {
				if slot.kind == 0 && explicitSubject(slot.subj) && simpleSlotValue(slot.val) {
					clause.slots = append(clause.slots, slot)
				}
			}
		}
		out = append(out, clause)
	}
	return out
}

func explicitSubject(subject string) bool {
	// Require more than a pronoun or a one-word generic key.
	return len(contentWords(subject)) >= 2
}

var qualifiedValue = regexp.MustCompile(`\b(?:at|in|on|for|from|with|to|and|or|when|since|during|only)\b`)

func simpleSlotValue(value string) bool {
	return len(strings.Fields(value)) <= 4 && !strings.ContainsAny(value, ",:;") &&
		!reDurationOrNumber.MatchString(value) && !qualifiedValue.MatchString(value)
}

func supersedesClause(newer, older decisionClause) bool {
	if newer.dropped != nil && older.only != nil {
		subject := normSubject(newer.dropped[1])
		return explicitSubject(subject) && subject == normSubject(older.only[1]) && newer.dropped[2] == older.only[2]
	}
	if newer.change != nil && older.timeOrPlace != nil {
		subject := normSubject(newer.change[1])
		return explicitSubject(subject) && subject == normSubject(older.timeOrPlace[1]) &&
			changeReplaces(newer.raw, older.raw)
	}
	return false
}

func compareDecisionClauses(a, b []decisionClause) float32 {
	for _, left := range a {
		for _, right := range b {
			if supersedesClause(left, right) || supersedesClause(right, left) {
				return 0.75
			}
			for _, x := range left.slots {
				for _, y := range right.slots {
					if x.subj == y.subj && !strings.Contains(x.val, y.val) && !strings.Contains(y.val, x.val) {
						return 0.75
					}
				}
			}
		}
	}
	return 0
}

func hasDecisionParagraph(text string) bool {
	// Also bound legacy evaluation for large, unpunctuated inputs.
	return len(text) > maxDecisionClause || decisionBoundary.MatchString(text)
}

func decisionContradiction(a, b string, clauses []decisionClause) float32 {
	if !hasDecisionParagraph(a) && !hasDecisionParagraph(b) {
		// Explicit scope-and-value removal also works on two short notes.
		if conf := DetectContradictionWithIntent(a, b, false); conf > 0 {
			return conf
		}
	}
	return compareDecisionClauses(clauses, decisionClauses(b))
}
