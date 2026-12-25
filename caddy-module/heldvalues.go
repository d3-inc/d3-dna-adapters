package dna

import (
	"encoding/json"
	"regexp"
	"strings"
)

var secretWord = regexp.MustCompile(
	`auth|token|secret|key|session|cookie|passw|csrf|xsrf|jwt|credential|oidc|nonce`)

// Secret-looking names whose value DNA itself verifies, or that hold no secret.
var alwaysSentHeaders = []string{"payment-authorization", "x-ans-status-token", "idempotency-key", "signature-key"}

// isHeldHeader reads a lowercase name: one like a credential's keeps its value at the site until asked for by name.
func isHeldHeader(name string) bool {
	return secretWord.MatchString(name) && !strings.HasPrefix(name, "sec-") && !contains(alwaysSentHeaders, name)
}

func heldField(held namesLists) *namesLists {
	if len(held.Headers) == 0 && len(held.Cookies) == 0 {
		return nil
	}
	return &held
}

// listableHeld leaves out, unflagged, a name longer than the endpoint reads, and flags a list past its cap.
func listableHeld(names []string) (listed []string, overflows bool) {
	listed = []string{}
	for _, name := range names {
		if len(name) <= namespaceNameMaxLength {
			listed = append(listed, name)
		}
	}
	return firstN(listed, forwardedMaxNames), len(listed) > forwardedMaxNames
}

// valuesToSend joins what the site always sends, what the profile names and what an `again` asks for.
func valuesToSend(site namesLists, held *profile, again namesLists) namesLists {
	sources := []namesLists{site, again}
	if held != nil {
		sources = append(sources, held.sendValues)
	}
	var send namesLists
	for _, source := range sources {
		send.Headers = append(send.Headers, source.Headers...)
		send.Cookies = append(send.Cookies, source.Cookies...)
	}
	return send
}

// againAsksForValues leaves out a name an `again` may not ask for, or one past the limit: the call still goes.
func againAsksForValues(d decision) namesLists {
	if !againAsksFor(d, "values") {
		return namesLists{}
	}
	values := objectOf(objectOf(d.again)["values"])
	return namesLists{
		Headers: readableNames(values["headers"], isReadableHeaderName),
		Cookies: readableNames(values["cookies"], isReadableCookieName),
	}
}

func readableNames(raw json.RawMessage, isReadable func(string) bool) []string {
	var entries []any
	if json.Unmarshal(raw, &entries) != nil {
		return nil
	}
	var names []string
	for _, entry := range entries {
		if name, ok := entry.(string); ok && isReadable(name) {
			names = append(names, name)
		}
	}
	return firstN(names, profileMaxSendValues)
}
