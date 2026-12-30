package dna

import (
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
)

const (
	insertMaxJSONBytes   = 8192
	insertMaxValueLength = 1024
	ownScriptPrefix      = "/.well-known/d3/"
)

var htmlAnchors = []string{"head-start", "head-end", "body-start", "body-end"}

var (
	attributeValue  = regexp.MustCompile(`^[\x20-\x7e]*$`)
	sitePathOnly    = regexp.MustCompile(`^/[A-Za-z0-9\-._~/%]*$`)
	escapedPathPart = regexp.MustCompile(`(?i)%2e|%2f|%5c`)
	linkRelChars    = regexp.MustCompile(`^[a-z ]{1,64}$`)
	pageControlMeta = regexp.MustCompile(`(?i)^(?:http-equiv|refresh|referrer|robots)$|bot`)
)

type htmlInsert struct {
	at    string
	tag   string
	attrs map[string]string
	json  json.RawMessage
}

type tagRule struct {
	// attributes lists what the tag may carry, in the order it is written.
	attributes []string
	isSafe     func(attrs map[string]string) bool
}

// The closed list: what each tag may carry, and the one value each must hold to keep a page safe.
var tagRules = map[string]tagRule{
	"script": {[]string{"src", "async", "defer", "type", "crossorigin"}, isSafeScript},
	"link":   {[]string{"rel", "href", "type", "title", "hreflang"}, isSafeLink},
	"meta":   {[]string{"name", "property", "content"}, isSafeMeta},
}

func parseHTMLInsert(raw map[string]any) (htmlInsert, bool) {
	at, _ := raw["at"].(string)
	tag, _ := raw["tag"].(string)
	if !contains(htmlAnchors, at) {
		return htmlInsert{}, false
	}
	insert := htmlInsert{at: at, tag: tag}
	if tag == "json" {
		value, present := raw["json"]
		return insert, present && hasOnly(raw, "do", "at", "tag", "json", "must", "when") &&
			jsonStringifiedSize(value) <= insertMaxJSONBytes
	}

	rule, known := tagRules[tag]
	rawAttrs, isObject := isRecord(raw["attrs"])
	if !known || !isObject || !hasOnly(raw, "do", "at", "tag", "attrs", "must", "when") ||
		!hasOnly(rawAttrs, rule.attributes...) {
		return htmlInsert{}, false
	}
	insert.attrs = make(map[string]string, len(rawAttrs))
	for name, rawValue := range rawAttrs {
		value, ok := rawValue.(string)
		if !ok || len(value) > insertMaxValueLength || !attributeValue.MatchString(value) {
			return htmlInsert{}, false
		}
		insert.attrs[name] = value
	}
	return insert, rule.isSafe(insert.attrs)
}

// isSafeScript takes a script under DNA's prefix on the site's own origin, nothing else: no other host, no escape.
func isSafeScript(attrs map[string]string) bool {
	src := attrs["src"]
	kind, typed := attrs["type"]
	return strings.HasPrefix(src, ownScriptPrefix) && sitePathOnly.MatchString(src) &&
		!strings.Contains(src, "..") && !escapedPathPart.MatchString(src) &&
		(!typed || kind == "module") && attrs["async"] == "" && attrs["defer"] == ""
}

func isSafeLink(attrs map[string]string) bool {
	return linkRelChars.MatchString(attrs["rel"]) && !namesForbiddenRel(attrs["rel"]) && isLinkTarget(attrs["href"])
}

func isLinkTarget(href string) bool {
	if sitePathOnly.MatchString(href) && !strings.HasPrefix(href, "//") {
		return true
	}
	parsed, err := url.Parse(href)
	return err == nil && parsed.Scheme == "https" && parsed.Host != ""
}

// isSafeMeta refuses a name that overrides a header no step may touch, or tells a crawler what to do with the page.
func isSafeMeta(attrs map[string]string) bool {
	name, named := attrs["name"]
	_, hasProperty := attrs["property"]
	_, hasContent := attrs["content"]
	return hasContent && named != hasProperty && !pageControlMeta.MatchString(name)
}

// keepJSONAsWritten gives each json insert its bytes from the plan, since a decoded object has lost its key order.
func keepJSONAsWritten(response []planStep, rawPlan json.RawMessage) {
	var written []json.RawMessage
	_ = json.Unmarshal(objectOf(rawPlan)["response"], &written)
	for i := range min(len(response), len(written)) {
		if response[i].insert.tag == "json" {
			response[i].insert.json = objectOf(written[i])["json"]
		}
	}
}
