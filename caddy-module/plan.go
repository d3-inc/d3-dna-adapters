package dna

import (
	"encoding/json"
	"regexp"
	"strings"
)

const (
	planMaxBytes         = 16_384
	planMaxSteps         = 32
	planMaxValueLength   = 4096
	conditionMaxStatuses = 16
	conditionMaxTypes    = 8
)

const (
	stepHeaderSet    = "header.set"
	stepHeaderAppend = "header.append"
	stepHeaderRemove = "header.remove"
	stepCookieRemove = "cookie.remove"
	stepQueryRemove  = "query.remove"
	stepRelay        = "relay"
	stepHTMLInsert   = "html.insert"
	// stepUnread stands for a step this build cannot read, so an endpoint may add steps an older build skips.
	stepUnread = "unread"
)

type planPhase int

const (
	requestPhase planPhase = iota
	responsePhase
)

var (
	stepHeaderValue = regexp.MustCompile(`^[\x20-\x7e\t]*$`)
	mediaTypeChars  = regexp.MustCompile(`^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$`)
)

// Headers about one connection, which no step may touch.
var hopByHopHeaders = []string{
	"connection", "content-length", "host", "keep-alive", "proxy-authenticate", "proxy-authorization",
	"proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
}

// A step must never weaken what the site's own security headers promise, send the visitor elsewhere, wipe their
// storage or report their visits to a third party.
var protectedResponseHeaders = append(append([]string{}, hopByHopHeaders...),
	"content-encoding", "content-security-policy", "content-security-policy-report-only",
	"cross-origin-embedder-policy", "cross-origin-opener-policy", "cross-origin-resource-policy",
	"permissions-policy", "referrer-policy", "set-cookie", "strict-transport-security", "x-content-type-options",
	"x-frame-options", edgeHeader, "clear-site-data", "content-disposition", "content-type", "location", "nel",
	"refresh", "report-to", "reporting-endpoints",
)

// A step must never hand the origin a credential, nor rewrite who the visitor is, where the request came from or
// what it asks for.
var protectedRequestHeaders = append(append(append([]string{}, hopByHopHeaders...), neverForwardedHeaders...),
	"payment-signature", "x-payment", "payment-authorization", paySessionHeader, personPassHeader,
	contentDigestHeader, "content-encoding", "content-type", "forwarded", "origin", "referer", "true-client-ip",
	"x-http-method", "x-http-method-override", "x-method-override", "x-original-url", "x-real-ip", "x-rewrite-url",
	"mcp-method", "mcp-name", "x-d3-identity", "x-d3-tier",
)

var protectedRequestPrefixes = []string{"cf-", "sec-", "x-forwarded-", "x-middleware-", "x-vercel-"}

type stepCondition struct {
	statuses []int
	types    []string
}

type planStep struct {
	do     string
	name   string
	value  string
	must   bool
	when   *stepCondition
	relay  relayTarget
	insert htmlInsert
}

// plan holds the steps of one passed request. This build has no standing steps and sends no outcome report, so it
// checks `standing` and `report` and keeps neither.
type plan struct {
	request  []planStep
	response []planStep
}

// requestRelay is the relay a request phase ends with.
func (p plan) requestRelay() (relayTarget, bool) {
	if len(p.request) == 0 || p.request[len(p.request)-1].do != stepRelay {
		return relayTarget{}, false
	}
	return p.request[len(p.request)-1].relay, true
}

func isProtectedHeader(phase planPhase, name string) bool {
	if phase == responsePhase {
		return strings.HasPrefix(name, "access-control-") || contains(protectedResponseHeaders, name)
	}
	// A CGI origin reads `x_real_ip` and `x-real-ip` as one variable.
	name = strings.ReplaceAll(name, "_", "-")
	if contains(protectedRequestHeaders, name) {
		return true
	}
	for _, prefix := range protectedRequestPrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

// parsePlan is false for a plan whose shape is not one a plan has. A step this build cannot read is kept as unread.
func parsePlan(raw json.RawMessage) (plan, bool) {
	if raw == nil {
		return plan{}, true
	}
	document, ok := decodeJSON(raw)
	record, isObject := isRecord(document)
	if !ok || !isObject || jsonStringifiedSize(record) > planMaxBytes {
		return plan{}, false
	}
	if !isAbsentOrBool(record, "report") || !isAbsentOrBool(record, "standing") {
		return plan{}, false
	}

	request, requestOK := parseSteps(record, "request", parseRequestStep)
	response, responseOK := parseSteps(record, "response", parseResponseStep)
	if !requestOK || !responseOK {
		return plan{}, false
	}
	// A relay replaces the origin, so a step after it could never run.
	for i, step := range request {
		if step.do == stepRelay && i != len(request)-1 {
			return plan{}, false
		}
	}
	keepJSONAsWritten(response, raw)
	return plan{request: request, response: response}, true
}

func isAbsentOrBool(record map[string]any, key string) bool {
	value, present := record[key]
	_, isBool := value.(bool)
	return !present || isBool
}

func parseSteps(record map[string]any, phase string, parseOne func(map[string]any) (planStep, bool)) ([]planStep, bool) {
	raw, present := record[phase]
	if !present {
		return nil, true
	}
	entries, ok := raw.([]any)
	if !ok || len(entries) > planMaxSteps {
		return nil, false
	}
	steps := make([]planStep, 0, len(entries))
	for _, entry := range entries {
		rawStep, ok := isRecord(entry)
		if !ok {
			return nil, false
		}
		step, ok := parseOne(rawStep)
		if !ok {
			step = unreadStep(rawStep)
		}
		steps = append(steps, step)
	}
	return steps, true
}

// unreadStep reads any `must` but an absent or false one as required: a step nobody here can read may mean what it says.
func unreadStep(raw map[string]any) planStep {
	must, present := raw["must"]
	return planStep{do: stepUnread, must: present && must != false}
}

// isRequired is whether the answer must be a 502 when the step cannot run. A relay says so by its onFail.
func (s planStep) isRequired() bool {
	if s.do == stepRelay {
		return s.relay.onFail == relayFailsWithError
	}
	return s.must
}

func parseRequestStep(raw map[string]any) (planStep, bool) {
	if !isAbsentOrBool(raw, "must") {
		return planStep{}, false
	}
	switch raw["do"] {
	case stepCookieRemove:
		return parseRemoval(raw, stepCookieRemove, isReadableCookieName)
	case stepQueryRemove:
		return parseRemoval(raw, stepQueryRemove, isStepQueryName)
	case stepRelay:
		return parseRelayStep(raw, "do", "to", "budgetMs", "onFail", "carry")
	}
	return parseHeaderStep(raw, requestPhase, "do", "name", "value", "must")
}

func parseResponseStep(raw map[string]any) (planStep, bool) {
	if !isAbsentOrBool(raw, "must") {
		return planStep{}, false
	}
	var step planStep
	var ok bool
	switch raw["do"] {
	case stepRelay:
		step, ok = parseRelayStep(raw, "do", "to", "budgetMs", "onFail", "carry", "when")
	case stepHTMLInsert:
		step = planStep{do: stepHTMLInsert, must: raw["must"] == true}
		step.insert, ok = parseHTMLInsert(raw)
	default:
		step, ok = parseHeaderStep(raw, responsePhase, "do", "name", "value", "must", "when")
	}
	if rawWhen, present := raw["when"]; ok && present {
		step.when, ok = parseCondition(rawWhen)
	}
	return step, ok
}

func parseRemoval(raw map[string]any, do string, isReadable func(string) bool) (planStep, bool) {
	name, ok := raw["name"].(string)
	if !ok || !hasOnly(raw, "do", "name", "must") || !isReadable(name) {
		return planStep{}, false
	}
	return planStep{do: do, name: name, must: raw["must"] == true}, true
}

func isStepQueryName(name string) bool {
	return queryNameChars.MatchString(name) && !isNamespaceParam(name)
}

func parseRelayStep(raw map[string]any, allowed ...string) (planStep, bool) {
	target, ok := parseRelayTarget(raw)
	return planStep{do: stepRelay, relay: target}, ok && hasOnly(raw, allowed...)
}

func parseHeaderStep(raw map[string]any, phase planPhase, allowed ...string) (planStep, bool) {
	do, _ := raw["do"].(string)
	name, isName := raw["name"].(string)
	if !hasOnly(raw, allowed...) || !isName || !headerNameChars.MatchString(name) || isProtectedHeader(phase, name) {
		return planStep{}, false
	}
	step := planStep{do: do, name: name, must: raw["must"] == true}
	rawValue, hasValue := raw["value"]
	switch do {
	case stepHeaderRemove:
		return step, !hasValue
	case stepHeaderSet, stepHeaderAppend:
		value, isText := rawValue.(string)
		step.value = value
		return step, isText && isStepHeaderValue(value) && !(name == "link" && linkHeaderNamesForbiddenRel(value))
	}
	return planStep{}, false
}

func isStepHeaderValue(value string) bool {
	return len(value) <= planMaxValueLength && stepHeaderValue.MatchString(value)
}

func parseCondition(raw any) (*stepCondition, bool) {
	record, ok := isRecord(raw)
	if !ok || !hasOnly(record, "status", "type") {
		return nil, false
	}
	statuses, statusesOK := parseListField(record, "status", conditionMaxStatuses, func(raw any) (int, bool) {
		return isWholeNumber(raw, 100, 599)
	})
	types, typesOK := parseListField(record, "type", conditionMaxTypes, func(raw any) (string, bool) {
		name, ok := raw.(string)
		return name, ok && mediaTypeChars.MatchString(name)
	})
	return &stepCondition{statuses: statuses, types: types}, statusesOK && typesOK
}
