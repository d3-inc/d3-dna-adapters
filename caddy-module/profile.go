package dna

import (
	"math"
	"regexp"
	"strings"
)

const (
	profileMaxBytes          = 16_384
	profileMaxRules          = 64
	profileDefaultTTLSeconds = 300
	profileMaxTTLSeconds     = 3600
	profileNamesPerKind      = 16
	profileMaxMethods        = 16
	profileMaxInValues       = 32
	profileMaxValueLength    = 1024
	profileMaxCredentials    = 8
	profileMaxSendBody       = 8
	profileMaxSendValues     = 32
	profileMaxBudgetMs       = 600_000
)

var (
	profileID        = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	headerNameChars  = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9a-z-]{1,256}$")
	cookieNameChars  = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$")
	queryNameChars   = regexp.MustCompile(`^[\x21-\x7e]{1,256}$`)
	queryNameEscapes = regexp.MustCompile(`[%+&=;#]`)
	methodName       = regexp.MustCompile(`^[A-Z]{1,16}$`)
	printableASCII   = regexp.MustCompile(`^[\x20-\x7e]+$`)
)

// Names the endpoint never reads, or reads with a value the adapter put there: a rule on one could match here only.
var unreadableHeaders = append(append([]string{}, neverForwardedHeaders...),
	"payment-authorization", paySessionHeader, personPassHeader, "payment-signature", "x-payment",
	"content-digest", "mcp-method", "mcp-name", "d3-visitor",
)

// Sent by nearly every client, so a credential named after one would make every request pay and fail closed.
var everydayHeaders = []string{
	"accept", "accept-encoding", "accept-language", "cache-control", "connection", "content-length",
	"content-type", "dnt", "forwarded", "origin", "pragma", "priority", "referer", "te", "true-client-ip",
	"upgrade-insecure-requests", "user-agent", "via", "x-real-ip",
}

var everydayHeaderPrefixes = []string{"sec-", "x-forwarded-", "cf-", "x-vercel-"}

var valueOps = []string{"exact", "prefix", "suffix", "contains"}

type valueTest struct {
	op     string
	value  string
	values []string
}

type pathTest struct {
	op    string
	value string
}

type requestMatch struct {
	path    *pathTest
	methods []string
	header  map[string]valueTest
	query   map[string]valueTest
	cookie  map[string]valueTest
}

type profileRule struct {
	id    string
	then  outcomeKind
	rate  float64
	relay relayTarget
	match requestMatch
}

type profileBudgets struct {
	decisionMs int
	payingMs   int
}

type profile struct {
	id          string
	ttlSeconds  int
	rules       []profileRule
	budgets     profileBudgets
	credentials []requestMatch
	sendBody    []requestMatch
	sendValues  namesLists
}

// parseProfile refuses a profile whole over a known field it cannot read, since one skipped rule could be the rate-1
// rule on a priced path, and ignores a top-level field it does not know.
// This build has no standing mechanism, so it never reads `standing`: those steps change no rule and no draw.
func parseProfile(raw any) *profile {
	record, ok := isRecord(raw)
	if !ok || jsonStringifiedSize(record) > profileMaxBytes {
		return nil
	}

	id, ok := record["id"].(string)
	if !ok || !profileID.MatchString(id) {
		return nil
	}

	ttl := profileDefaultTTLSeconds
	if rawTTL, present := record["ttlSeconds"]; present {
		if ttl, ok = isWholeNumber(rawTTL, 1, profileMaxTTLSeconds); !ok {
			return nil
		}
	}

	rules, ok := parseRules(record["rules"])
	if !ok {
		return nil
	}

	budgets, ok := parseBudgets(record)
	if !ok {
		return nil
	}

	credentials, ok := parseListField(record, "credentials", profileMaxCredentials, parseCredential)
	if !ok {
		return nil
	}

	sendBody, ok := parseListField(record, "sendBody", profileMaxSendBody, parsePathedMatch)
	if !ok {
		return nil
	}

	sendValues, ok := parseSendValues(record)
	if !ok {
		return nil
	}

	return &profile{
		id: id, ttlSeconds: ttl, rules: rules, budgets: budgets, credentials: credentials, sendBody: sendBody,
		sendValues: sendValues,
	}
}

func parseRules(raw any) ([]profileRule, bool) {
	entries, ok := raw.([]any)
	if !ok || len(entries) > profileMaxRules {
		return nil, false
	}
	rules := make([]profileRule, 0, len(entries))
	for _, entry := range entries {
		rule, ok := parseRule(entry)
		if !ok {
			return nil, false
		}
		rules = append(rules, rule)
	}
	return rules, true
}

func parseRule(raw any) (profileRule, bool) {
	record, ok := isRecord(raw)
	if !ok {
		return profileRule{}, false
	}
	id, ok := record["id"].(string)
	if !ok || !profileID.MatchString(id) {
		return profileRule{}, false
	}
	match, ok := parseMatch(record["match"])
	if !ok {
		return profileRule{}, false
	}

	switch record["then"] {
	case "block":
		if !hasOnly(record, "id", "then", "match") || !namesPaths(match) {
			return profileRule{}, false
		}
		return profileRule{id: id, then: outcomeBlock, match: match}, true
	case "sample":
		if !hasOnly(record, "id", "then", "rate", "match") {
			return profileRule{}, false
		}
		rate, ok := exactSampleRate(record["rate"])
		return profileRule{id: id, then: outcomeSample, rate: rate, match: match}, ok
	case "relay":
		if !hasOnly(record, "id", "then", "to", "budgetMs", "onFail", "carry", "match") || !namesPaths(match) {
			return profileRule{}, false
		}
		target, ok := parseRelayTarget(record)
		return profileRule{id: id, then: outcomeRelay, relay: target, match: match}, ok
	}
	return profileRule{}, false
}

// namesPaths refuses a match on every path: a block or relay on all of them would take the site down and stop
// the calls that fix it, and `sendBody` on all of them would send every upload.
func namesPaths(match requestMatch) bool {
	if match.path == nil {
		return false
	}
	if match.path.op == "exact" {
		return true
	}
	return match.path.value != "/"
}

// exactSampleRate takes 1/n from 1/1 to 1/1000 and refuses a rate it would have to round.
func exactSampleRate(raw any) (float64, bool) {
	rate, ok := numberOf(raw)
	if !ok || math.IsInf(rate, 0) || rate <= 0 || rate > 1 {
		return 0, false
	}
	n := math.Round(1 / rate)
	return rate, n >= 1 && n <= 1000 && 1/n == rate
}

func parseMatch(raw any) (requestMatch, bool) {
	record, ok := isRecord(raw)
	if !ok || !hasOnly(record, "path", "method", "header", "query", "cookie") {
		return requestMatch{}, false
	}

	var match requestMatch
	if rawPath, present := record["path"]; present {
		path, ok := parsePathTest(rawPath)
		if !ok {
			return requestMatch{}, false
		}
		match.path = &path
	}
	if rawMethods, present := record["method"]; present {
		if match.methods, ok = parseMethods(rawMethods); !ok {
			return requestMatch{}, false
		}
	}

	kinds := []struct {
		key        string
		isReadable func(string) bool
		into       *map[string]valueTest
	}{
		{"header", isReadableHeaderName, &match.header},
		{"query", isReadableQueryName, &match.query},
		{"cookie", isReadableCookieName, &match.cookie},
	}
	for _, kind := range kinds {
		rawTests, present := record[kind.key]
		if !present {
			continue
		}
		if *kind.into, ok = parseNamedTests(rawTests, kind.isReadable); !ok {
			return requestMatch{}, false
		}
	}
	return match, true
}

// A header name in capitals would never match the lowercased name the endpoint reads, so it is refused.
func isReadableHeaderName(name string) bool {
	return headerNameChars.MatchString(name) && !contains(unreadableHeaders, name)
}

func isReadableQueryName(name string) bool {
	return queryNameChars.MatchString(name) && !queryNameEscapes.MatchString(name) && !isNamespaceParam(name)
}

func isReadableCookieName(name string) bool {
	return cookieNameChars.MatchString(name) && !isReservedCookie(name) && !isNamespaceCookie(name)
}

func isEverydayHeader(name string) bool {
	if contains(everydayHeaders, name) {
		return true
	}
	for _, prefix := range everydayHeaderPrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func parsePathTest(raw any) (pathTest, bool) {
	record, ok := isRecord(raw)
	if !ok || !hasOnly(record, "op", "value") {
		return pathTest{}, false
	}
	op, _ := record["op"].(string)
	value, isValue := testValueOf(record["value"])
	if !contains(valueOps, op) || !isValue {
		return pathTest{}, false
	}
	if (op == "exact" || op == "prefix") && !strings.HasPrefix(value, "/") {
		return pathTest{}, false
	}
	return pathTest{op: op, value: value}, true
}

func parseMethods(raw any) ([]string, bool) {
	entries, ok := raw.([]any)
	if !ok || len(entries) == 0 || len(entries) > profileMaxMethods {
		return nil, false
	}
	methods := make([]string, 0, len(entries))
	for _, entry := range entries {
		method, ok := entry.(string)
		if !ok || !methodName.MatchString(method) {
			return nil, false
		}
		methods = append(methods, method)
	}
	return methods, true
}

func parseNamedTests(raw any, isReadable func(string) bool) (map[string]valueTest, bool) {
	record, ok := isRecord(raw)
	if !ok || len(record) == 0 || len(record) > profileNamesPerKind {
		return nil, false
	}
	tests := make(map[string]valueTest, len(record))
	for name, rawTest := range record {
		if !isReadable(name) {
			return nil, false
		}
		test, ok := parseValueTest(rawTest)
		if !ok {
			return nil, false
		}
		tests[name] = test
	}
	return tests, true
}

func parseValueTest(raw any) (valueTest, bool) {
	record, ok := isRecord(raw)
	if !ok {
		return valueTest{}, false
	}
	op, _ := record["op"].(string)
	switch {
	case op == "present" || op == "absent":
		return valueTest{op: op}, hasOnly(record, "op")
	case op == "in":
		values, ok := parseInValues(record)
		return valueTest{op: op, values: values}, ok
	case contains(valueOps, op) && hasOnly(record, "op", "value"):
		value, ok := testValueOf(record["value"])
		return valueTest{op: op, value: value}, ok
	}
	return valueTest{}, false
}

func parseInValues(record map[string]any) ([]string, bool) {
	entries, ok := record["values"].([]any)
	if !hasOnly(record, "op", "values") || !ok || len(entries) == 0 || len(entries) > profileMaxInValues {
		return nil, false
	}
	values := make([]string, 0, len(entries))
	for _, entry := range entries {
		value, ok := testValueOf(entry)
		if !ok {
			return nil, false
		}
		values = append(values, value)
	}
	return values, true
}

// testValueOf takes printable ASCII only: a value a header table could not hold never compares as the endpoint's does.
func testValueOf(raw any) (string, bool) {
	value, ok := raw.(string)
	return value, ok && len(value) <= profileMaxValueLength && printableASCII.MatchString(value)
}

func parseBudgets(record map[string]any) (profileBudgets, bool) {
	raw, present := record["budgets"]
	if !present {
		return profileBudgets{}, true
	}
	budgets, ok := isRecord(raw)
	if !ok || !hasOnly(budgets, "decisionMs", "payingMs") {
		return profileBudgets{}, false
	}
	var parsed profileBudgets
	for key, into := range map[string]*int{"decisionMs": &parsed.decisionMs, "payingMs": &parsed.payingMs} {
		value, present := budgets[key]
		if !present {
			continue
		}
		if *into, ok = isWholeNumber(value, 1, profileMaxBudgetMs); !ok {
			return profileBudgets{}, false
		}
	}
	return parsed, true
}

func parseListField[T any](record map[string]any, key string, limit int, parseOne func(any) (T, bool)) ([]T, bool) {
	raw, present := record[key]
	if !present {
		return nil, true
	}
	entries, ok := raw.([]any)
	if !ok || len(entries) == 0 || len(entries) > limit {
		return nil, false
	}
	parsed := make([]T, 0, len(entries))
	for _, entry := range entries {
		one, ok := parseOne(entry)
		if !ok {
			return nil, false
		}
		parsed = append(parsed, one)
	}
	return parsed, true
}

// parseCredential takes one present-style test on one header or cookie: a credential is something a request carries.
func parseCredential(raw any) (requestMatch, bool) {
	record, ok := isRecord(raw)
	if !ok || !hasOnly(record, "header", "cookie") || len(record) != 1 {
		return requestMatch{}, false
	}
	match, ok := parseMatch(record)
	if !ok {
		return requestMatch{}, false
	}
	tests, isHeader := match.header, true
	if tests == nil {
		tests, isHeader = match.cookie, false
	}
	if len(tests) != 1 {
		return requestMatch{}, false
	}
	for name, test := range tests {
		if test.op == "absent" || (isHeader && isEverydayHeader(name)) {
			return requestMatch{}, false
		}
	}
	return match, true
}

func parseSendValues(profile map[string]any) (namesLists, bool) {
	raw, present := profile["sendValues"]
	if !present {
		return namesLists{}, true
	}
	record, ok := isRecord(raw)
	if !ok || len(record) == 0 || !hasOnly(record, "headers", "cookies") {
		return namesLists{}, false
	}
	headers, headersOK := parseListField(record, "headers", profileMaxSendValues, nameThat(isReadableHeaderName))
	cookies, cookiesOK := parseListField(record, "cookies", profileMaxSendValues, nameThat(isReadableCookieName))
	return namesLists{Headers: headers, Cookies: cookies}, headersOK && cookiesOK
}

func nameThat(isReadable func(string) bool) func(any) (string, bool) {
	return func(raw any) (string, bool) {
		name, ok := raw.(string)
		return name, ok && isReadable(name)
	}
}

func parsePathedMatch(raw any) (requestMatch, bool) {
	match, ok := parseMatch(raw)
	return match, ok && namesPaths(match)
}
