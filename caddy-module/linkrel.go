package dna

import (
	"regexp"
	"strings"
)

// Each loads, applies or replaces something on the page beyond a hint: a style sheet, a fetch, the canonical address.
var forbiddenLinkRels = []string{"stylesheet", "import", "canonical", "preload", "modulepreload"}

var (
	notRelLetters = regexp.MustCompile(`[^a-z]+`)
	// The quoted string comes first, so a bracket inside one never starts a target.
	quotedOrTarget = regexp.MustCompile(`"(?:\\.|[^"\\])*"|<[^>]*>`)
	relParameter   = regexp.MustCompile(`(?i)\brel\*?\s*=\s*("(?:\\.|[^"\\])*"|[^;,]*)`)
	quotedPair     = regexp.MustCompile(`\\(.)`)
)

func namesForbiddenRel(rel string) bool {
	for _, token := range notRelLetters.Split(strings.ToLower(rel), -1) {
		if contains(forbiddenLinkRels, token) {
			return true
		}
	}
	return false
}

// linkHeaderNamesForbiddenRel drops the targets first, so a path holding one of the words is no reason to refuse.
func linkHeaderNamesForbiddenRel(value string) bool {
	params := quotedOrTarget.ReplaceAllStringFunc(value, func(part string) string {
		if strings.HasPrefix(part, "<") {
			return ""
		}
		return part
	})
	for _, match := range relParameter.FindAllStringSubmatch(params, -1) {
		if namesForbiddenRel(quotedPair.ReplaceAllString(match[1], "$1")) {
			return true
		}
	}
	return false
}
