package dna

import (
	"net/http"
	"sort"
	"strconv"
	"strings"
)

const (
	forwardedValueMaxLength = 2048
	forwardedMaxTotalLength = 16_384
	forwardedMaxCookies     = 256
	forwardedMaxNames       = 128
	namespaceMaxCookies     = 8
	namespaceMaxTotalLength = 4096
	namespaceNameMaxLength  = 256
)

// The proxy owns the first four; the rest are credentials the endpoint must never see, and no setting opts one in.
var neverForwardedHeaders = []string{
	"connection", "transfer-encoding", "content-length", "host", "authorization", "proxy-authorization",
	"cookie", "mcp-param-dna-key", "x-vercel-oidc-token", "cf-access-jwt-assertion", "cf-access-client-id",
	"cf-access-client-secret",
}

var headerLengthCaps = map[string]int{
	"x-scitt-receipt":           1_398_104,
	"x-ans-status-token":        1_398_104,
	"dpop":                      8192,
	"accept":                    256,
	"sec-fetch-mode":            32,
	"sec-fetch-dest":            32,
	"upgrade-insecure-requests": 32,
	"sec-ch-ua":                 256,
	"sec-ch-ua-platform":        256,
	"sec-ch-ua-mobile":          256,
	"accept-language":           256,
	"payment-signature":         4096,
	"x-payment":                 4096,
	"payment-authorization":     4096,
	paySessionHeader:            4096,
}

type exclusions struct {
	headers []string
	cookies []string
}

// parseNameList never caps the list: an excluded name cut here would be sent.
func parseNameList(entries []string, lowercase bool) []string {
	var names []string
	for _, entry := range entries {
		for _, name := range strings.Split(entry, ",") {
			name = strings.TrimSpace(name)
			if lowercase {
				name = strings.ToLower(name)
			}
			if name != "" && !contains(names, name) {
				names = append(names, name)
			}
		}
	}
	return names
}

type namesFlags struct {
	Headers bool `json:"headers"`
	Cookies bool `json:"cookies"`
}

type namesLists struct {
	Headers []string `json:"headers"`
	Cookies []string `json:"cookies"`
}

type forwarded struct {
	headers        map[string]string
	cookies        map[string]string
	droppedHeaders []string
	droppedCookies []string
	held           namesLists
	unlisted       namesFlags
}

type candidate struct {
	isHeader bool
	name     string
	value    string
}

func (c candidate) size() int { return len(c.name) + len(c.value) }

// forwardAll sends a site's cookie, or a header that reads like a credential, by name alone unless `send` names it.
func forwardAll(header http.Header, exclude exclusions, send namesLists) forwarded {
	out := forwarded{headers: map[string]string{}, cookies: map[string]string{}}
	var pooled []candidate

	names, values := lowercaseHeaders(header)
	for _, name := range names {
		if contains(neverForwardedHeaders, name) || contains(exclude.headers, name) {
			continue
		}
		value := values[name]
		if limit, capped := headerLengthCaps[name]; capped {
			if len(value) > limit {
				out.droppedHeaders = append(out.droppedHeaders, name)
			} else {
				out.headers[name] = value
			}
			continue
		}
		if isHeldHeader(name) && !contains(send.Headers, name) {
			out.held.Headers = append(out.held.Headers, name)
			continue
		}
		pooled = append(pooled, candidate{isHeader: true, name: name, value: value})
	}

	seen := map[string]bool{}
	ours := namespaceBudget{}
	theirs := 0
	for _, pair := range cookiesOf(cookieHeaderOf(header)) {
		if isOwnCookie(pair.name) || contains(exclude.cookies, pair.name) || seen[pair.name] {
			continue
		}
		seen[pair.name] = true
		if isNamespaceCookie(pair.name) {
			out.keepNamespaceCookie(pair, &ours)
			continue
		}
		if !contains(send.Cookies, pair.name) {
			out.held.Cookies = append(out.held.Cookies, pair.name)
			continue
		}
		theirs++
		if theirs > forwardedMaxCookies {
			out.droppedCookies = append(out.droppedCookies, pair.name)
		} else {
			pooled = append(pooled, candidate{name: pair.name, value: pair.value})
		}
	}

	for _, kept := range out.withinTotal(pooled) {
		if kept.isHeader {
			out.headers[kept.name] = kept.value
		} else {
			out.cookies[kept.name] = kept.value
		}
	}
	out.capNameLists()
	return out
}

type namespaceBudget struct {
	count  int
	length int
}

// keepNamespaceCookie keeps the ones we set in place; any other name wearing our prefix shares a small budget and
// is dropped unnamed past it, since naming them would overflow the list the endpoint reads as "ours may be missing".
func (out *forwarded) keepNamespaceCookie(pair cookiePair, budget *namespaceBudget) {
	if isReservedCookie(pair.name) {
		if len(pair.value) > forwardedValueMaxLength {
			out.droppedCookies = append(out.droppedCookies, pair.name)
		} else {
			out.cookies[pair.name] = pair.value
		}
		return
	}
	size := len(pair.name) + len(pair.value)
	if len(pair.name) > namespaceNameMaxLength || budget.count >= namespaceMaxCookies ||
		budget.length+size > namespaceMaxTotalLength {
		return
	}
	budget.count++
	budget.length += size
	out.cookies[pair.name] = pair.value
}

func (out *forwarded) withinTotal(pooled []candidate) []candidate {
	var fitting []candidate
	total := 0
	for _, each := range pooled {
		if len(each.value) > forwardedValueMaxLength {
			out.nameDrop(each)
			continue
		}
		fitting = append(fitting, each)
		total += each.size()
	}
	if total <= forwardedMaxTotalLength {
		return fitting
	}

	longestFirst := make([]int, len(fitting))
	for i := range longestFirst {
		longestFirst[i] = i
	}
	sort.SliceStable(longestFirst, func(a, b int) bool {
		return fitting[longestFirst[a]].size() > fitting[longestFirst[b]].size()
	})
	dropped := map[int]bool{}
	for _, i := range longestFirst {
		if total <= forwardedMaxTotalLength {
			break
		}
		dropped[i] = true
		total -= fitting[i].size()
		out.nameDrop(fitting[i])
	}

	kept := fitting[:0:0]
	for i, each := range fitting {
		if !dropped[i] {
			kept = append(kept, each)
		}
	}
	return kept
}

func (out *forwarded) nameDrop(c candidate) {
	if c.isHeader {
		out.droppedHeaders = append(out.droppedHeaders, c.name)
	} else {
		out.droppedCookies = append(out.droppedCookies, c.name)
	}
}

func (out *forwarded) capNameLists() {
	out.held.Headers, out.unlisted.Headers = listableHeld(out.held.Headers)
	out.held.Cookies, out.unlisted.Cookies = listableHeld(out.held.Cookies)
	if len(out.droppedHeaders) > forwardedMaxNames {
		out.droppedHeaders = out.droppedHeaders[:forwardedMaxNames]
		out.unlisted.Headers = true
	}
	if len(out.droppedCookies) > forwardedMaxNames {
		out.droppedCookies = out.droppedCookies[:forwardedMaxNames]
		out.unlisted.Cookies = true
	}
}

func (out *forwarded) nameDroppedHeader(name string) {
	if len(out.droppedHeaders) < forwardedMaxNames {
		out.droppedHeaders = append(out.droppedHeaders, name)
	} else {
		out.unlisted.Headers = true
	}
}

// withheld is the payload's account of what it held back: the exclusions echoed under their cap, and each kind
// past a list flagged, so the endpoint reads every unlisted name of it as withheld.
func withheld(exclude exclusions, unlisted namesFlags) (*namesLists, *namesFlags) {
	overflow := namesFlags{
		Headers: unlisted.Headers || len(exclude.headers) > forwardedMaxNames,
		Cookies: unlisted.Cookies || len(exclude.cookies) > forwardedMaxNames,
	}
	var excluded *namesLists
	if len(exclude.headers) > 0 || len(exclude.cookies) > 0 {
		excluded = &namesLists{
			Headers: append([]string{}, firstN(exclude.headers, forwardedMaxNames)...),
			Cookies: append([]string{}, firstN(exclude.cookies, forwardedMaxNames)...),
		}
	}
	if !overflow.Headers && !overflow.Cookies {
		return excluded, nil
	}
	return excluded, &overflow
}

func exclusionOverflowWarning(exclude exclusions) string {
	var lines []string
	if n := len(exclude.headers); n > forwardedMaxNames {
		lines = append(lines, overflowLine("headers", "header", n))
	}
	if n := len(exclude.cookies); n > forwardedMaxNames {
		lines = append(lines, overflowLine("cookies", "cookie", n))
	}
	return strings.Join(lines, "; ")
}

func overflowLine(kind, singular string, n int) string {
	return "exclude_" + kind + " lists " + strconv.Itoa(n) + " names, past the 128 DNA is sent: it reads any " +
		singular + " a request lacks as kept back, and skips the rules that check one"
}

func firstN(list []string, n int) []string {
	if len(list) > n {
		return list[:n]
	}
	return list
}

// lowercaseHeaders joins repeated values with ", ", as a fetch Headers object does in our other adapters.
func lowercaseHeaders(header http.Header) (names []string, values map[string]string) {
	joined := map[string][]string{}
	for name, each := range header {
		lower := strings.ToLower(name)
		joined[lower] = append(joined[lower], each...)
	}
	values = make(map[string]string, len(joined))
	for name, each := range joined {
		names = append(names, name)
		values[name] = strings.Join(each, ", ")
	}
	sort.Strings(names)
	return names, values
}

// cookieHeaderOf joins repeated Cookie lines with "; ", as HTTP/2 splits one jar across them.
func cookieHeaderOf(header http.Header) string {
	return strings.Join(header.Values("Cookie"), "; ")
}
