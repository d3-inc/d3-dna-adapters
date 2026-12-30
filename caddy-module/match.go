package dna

import (
	"net/http"
	"regexp"
	"strings"
)

// requestFacts is what a profile rule can read of a request. path is "" when the endpoint might read it another way.
type requestFacts struct {
	path         string
	method       string
	headers      http.Header
	query        []queryParam
	cookies      map[string]string
	exclude      exclusions
	absenceKnown absenceKnown
	hasLocalPath bool
}

// absenceKnown holds when there are few enough names that forwarding drops none unnamed.
type absenceKnown struct {
	headers bool
	cookies bool
}

type outcomeKind int

const (
	outcomeNone outcomeKind = iota
	outcomeBlock
	outcomeSample
	outcomeRelay
)

type localOutcome struct {
	kind   outcomeKind
	ruleID string
	rate   float64
	relay  relayTarget
}

// answersAlone is whether the rule answers without a decision call.
func (o localOutcome) answersAlone() bool { return o.kind == outcomeBlock || o.kind == outcomeRelay }

type localRuleSwitches struct {
	blocks bool
	relays bool
	// siteSampleRate is the rate the site set itself, or 0: a sample rule then applies only where it raises it.
	siteSampleRate float64
}

// The endpoint's own well-known pages, which its rules can exempt: no local rule may answer for one.
var exemptPaths = []string{
	"/robots.txt", "/llms.txt", "/llms-full.txt", "/favicon.ico", "/manifest.json", "/site.webmanifest",
	"/ads.txt", "/app-ads.txt", "/security.txt", "/humans.txt",
}

var exemptPathPatterns = []*regexp.Regexp{
	regexp.MustCompile(`^/sitemap[^/]*\.xml$`),
	regexp.MustCompile(`^/apple-touch-icon[^/]*\.png$`),
}

var printablePathChars = regexp.MustCompile(`^[\x21-\x7e]*$`)

// A URL parser re-encodes these, and the endpoint reads `\` as `/`: a path holding one is read by no rule.
const pathCharsReadTwoWays = "%\\;#?\"<>`{}"

func factsOf(r *http.Request, target requestTarget, exclude exclusions) requestFacts {
	cookies := firstOfEachCookie(cookieHeaderOf(r.Header))
	path, ok := canonicalLocalPath(target.escapedPath)
	return requestFacts{
		path:         path,
		hasLocalPath: ok,
		method:       r.Method,
		headers:      r.Header,
		query:        parseQuery(target.rawQuery),
		cookies:      cookies,
		exclude:      exclude,
		absenceKnown: absenceKnown{
			headers: len(r.Header) <= forwardedMaxNames && len(exclude.headers) <= forwardedMaxNames,
			cookies: len(cookies) <= forwardedMaxNames && len(exclude.cookies) <= forwardedMaxNames,
		},
	}
}

// canonicalLocalPath reads a path the endpoint's way or not at all, so a local rule matches less than its rule, never more.
func canonicalLocalPath(escapedPath string) (string, bool) {
	if !strings.HasPrefix(escapedPath, "/") || !printablePathChars.MatchString(escapedPath) ||
		strings.ContainsAny(escapedPath, pathCharsReadTwoWays) {
		return "", false
	}
	var segments []string
	for _, segment := range strings.Split(escapedPath, "/") {
		switch segment {
		case "", ".":
		case "..":
			if len(segments) > 0 {
				segments = segments[:len(segments)-1]
			}
		default:
			segments = append(segments, segment)
		}
	}
	return "/" + strings.Join(segments, "/"), true
}

func isExemptPath(path string) bool {
	if path == "/.well-known" || strings.HasPrefix(path, "/.well-known/") || contains(exemptPaths, path) {
		return true
	}
	for _, pattern := range exemptPathPatterns {
		if pattern.MatchString(path) {
			return true
		}
	}
	return false
}

func outcomeOf(p *profile, facts requestFacts, switches localRuleSwitches) localOutcome {
	if p == nil {
		return localOutcome{}
	}
	if !facts.hasLocalPath {
		return unreadablePathOutcome(p, facts, switches)
	}
	if isExemptPath(facts.path) {
		return localOutcome{}
	}
	for _, rule := range p.rules {
		if !isSwitchedOn(rule, switches) || !matchesRequest(rule.match, facts) {
			continue
		}
		return localOutcome{kind: rule.then, ruleID: rule.id, rate: rule.rate, relay: rule.relay}
	}
	return localOutcome{}
}

// unreadablePathOutcome draws a path no rule can read at the highest rate a sample rule could give it, since it may be
// a priced path written another way (`/premium/%61`). No block or relay applies to it.
func unreadablePathOutcome(p *profile, facts requestFacts, switches localRuleSwitches) localOutcome {
	var highest *profileRule
	for i, rule := range p.rules {
		if rule.then != outcomeSample || !isSwitchedOn(rule, switches) {
			continue
		}
		if rule.match.path == nil && !matchesRequest(rule.match, facts) {
			continue
		}
		if highest == nil || rule.rate > highest.rate {
			highest = &p.rules[i]
		}
	}
	if highest == nil {
		return localOutcome{}
	}
	return localOutcome{kind: outcomeSample, ruleID: highest.id, rate: highest.rate}
}

func isSwitchedOn(rule profileRule, switches localRuleSwitches) bool {
	switch rule.then {
	case outcomeBlock:
		return switches.blocks
	case outcomeRelay:
		return switches.relays
	}
	return switches.siteSampleRate == 0 || rule.rate > switches.siteSampleRate
}

func matchesRequest(match requestMatch, facts requestFacts) bool {
	if match.path != nil && (!facts.hasLocalPath || !pathHolds(*match.path, facts.path)) {
		return false
	}
	if match.methods != nil && !contains(match.methods, facts.method) {
		return false
	}
	return headerTestsHold(match.header, facts) && queryTestsHold(match.query, facts) &&
		cookieTestsHold(match.cookie, facts)
}

func headerTestsHold(tests map[string]valueTest, facts requestFacts) bool {
	for name, test := range tests {
		if contains(facts.exclude.headers, name) || (test.op == "absent" && !facts.absenceKnown.headers) {
			return false
		}
		var present []string
		if values := facts.headers.Values(name); len(values) > 0 {
			present = []string{strings.Join(values, ", ")}
		}
		if !valueHolds(test, present) {
			return false
		}
	}
	return true
}

func queryTestsHold(tests map[string]valueTest, facts requestFacts) bool {
	for name, test := range tests {
		if isNamespaceParam(name) || !valueHolds(test, queryValues(facts.query, name)) {
			return false
		}
	}
	return true
}

// cookieTestsHold never matches a value holding `%`: the endpoint compares the decoded value.
func cookieTestsHold(tests map[string]valueTest, facts requestFacts) bool {
	for name, test := range tests {
		if isNamespaceCookie(name) || contains(facts.exclude.cookies, name) {
			return false
		}
		if test.op == "absent" && !facts.absenceKnown.cookies {
			return false
		}
		var present []string
		if value, ok := facts.cookies[name]; ok {
			if strings.Contains(value, "%") {
				return false
			}
			present = []string{value}
		}
		if !valueHolds(test, present) {
			return false
		}
	}
	return true
}

func pathHolds(test pathTest, path string) bool {
	switch test.op {
	case "exact":
		return path == test.value
	case "prefix":
		return test.value == "/" || path == test.value || strings.HasPrefix(path, test.value+"/")
	case "suffix":
		return strings.HasSuffix(path, test.value)
	case "contains":
		return strings.Contains(path, test.value)
	}
	return false
}

func valueHolds(test valueTest, present []string) bool {
	switch test.op {
	case "present":
		return len(present) > 0
	case "absent":
		return len(present) == 0
	}
	for _, value := range present {
		if valueSatisfies(test, value) {
			return true
		}
	}
	return false
}

func valueSatisfies(test valueTest, value string) bool {
	switch test.op {
	case "in":
		return contains(test.values, value)
	case "exact":
		return value == test.value
	case "prefix":
		return strings.HasPrefix(value, test.value)
	case "suffix":
		return strings.HasSuffix(value, test.value)
	case "contains":
		return strings.Contains(value, test.value)
	}
	return false
}

func presentsProfileCredential(p *profile, facts requestFacts) bool {
	if p == nil {
		return false
	}
	for _, credential := range p.credentials {
		if matchesRequest(credential, facts) {
			return true
		}
	}
	return false
}
