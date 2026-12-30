package dna

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	paySessionCookie    = "__Host-d3pay"
	paySessionHeader    = "d3pay-session"
	personPassCookie    = "__Host-d3person"
	personPassHeader    = "d3pay-person"
	visitorZoneCookie   = "__Secure-d3visitor"
	visitorHostCookie   = "__Host-d3visitor"
	payHandoffParam     = "d3pay_handoff"
	namespaceParamStart = "d3pay_"
	ownCredentialMaxLen = 4096
)

// The lowercase letter keeps out our apps' own cookies, `__Host-d3_acquisition` and `__Secure-d3-admin.*`.
var namespaceCookie = regexp.MustCompile(`^__(?:Host|Secure)-d3[a-z]`)

var ownCookies = []string{paySessionCookie, personPassCookie}

var reservedCookies = []string{paySessionCookie, personPassCookie, visitorZoneCookie, visitorHostCookie}

func isNamespaceCookie(name string) bool { return namespaceCookie.MatchString(name) }

func isNamespaceParam(name string) bool { return strings.HasPrefix(name, namespaceParamStart) }

func isOwnCookie(name string) bool { return contains(ownCookies, name) }

func isReservedCookie(name string) bool { return contains(reservedCookies, name) }

type cookiePair struct {
	name  string
	value string
}

func cookieNameOf(pair string) string {
	if eq := strings.IndexByte(pair, '='); eq != -1 {
		pair = pair[:eq]
	}
	return strings.TrimSpace(pair)
}

func cookiesOf(header string) []cookiePair {
	var pairs []cookiePair
	for _, pair := range strings.Split(header, ";") {
		eq := strings.IndexByte(pair, '=')
		if eq == -1 {
			continue
		}
		if name := cookieNameOf(pair); name != "" {
			pairs = append(pairs, cookiePair{name: name, value: strings.TrimSpace(pair[eq+1:])})
		}
	}
	return pairs
}

func readCookie(header, name string) (string, bool) {
	for _, pair := range cookiesOf(header) {
		if pair.name == name {
			return pair.value, true
		}
	}
	return "", false
}

func firstOfEachCookie(header string) map[string]string {
	cookies := map[string]string{}
	for _, pair := range cookiesOf(header) {
		if _, seen := cookies[pair.name]; !seen {
			cookies[pair.name] = pair.value
		}
	}
	return cookies
}

// withoutNamespaceCookies drops every cookie of ours by the name a browser reads, so `__Host-d3person =x` goes too.
func withoutNamespaceCookies(header string) (string, bool) {
	return cookieHeaderWithout(header, isNamespaceCookie)
}

// cookieHeaderWithout is false when nothing is left.
func cookieHeaderWithout(header string, drops func(name string) bool) (string, bool) {
	var kept []string
	for _, pair := range strings.Split(header, ";") {
		pair = strings.TrimSpace(pair)
		if pair != "" && !drops(cookieNameOf(pair)) {
			kept = append(kept, pair)
		}
	}
	return strings.Join(kept, "; "), len(kept) > 0
}

func holdsNamespaceCookie(header string) bool {
	for _, pair := range strings.Split(header, ";") {
		if isNamespaceCookie(cookieNameOf(strings.TrimSpace(pair))) {
			return true
		}
	}
	return false
}

type queryParam struct {
	name  string
	value string
}

// parseQuery reads a query as URLSearchParams does: `&`-separated, `+` as a space, a bad escape kept as written.
func parseQuery(rawQuery string) []queryParam {
	var params []queryParam
	for _, pair := range strings.Split(rawQuery, "&") {
		if pair == "" {
			continue
		}
		name, value, _ := strings.Cut(pair, "=")
		params = append(params, queryParam{name: formDecode(name), value: formDecode(value)})
	}
	return params
}

func queryValues(params []queryParam, name string) []string {
	var values []string
	for _, param := range params {
		if param.name == name {
			values = append(values, param.value)
		}
	}
	return values
}

func formDecode(s string) string {
	decoded := percentDecode(strings.ReplaceAll(s, "+", " "), func(byte) bool { return true })
	return strings.ToValidUTF8(decoded, "\uFFFD")
}

// paramNameOf decodes escape by escape, keeping one that is not ASCII, so `d3pay%5Flater%FF` still reads as ours.
func paramNameOf(pair string) string {
	name, _, _ := strings.Cut(pair, "=")
	return percentDecode(strings.ReplaceAll(name, "+", " "), func(b byte) bool { return b < utf8.RuneSelf })
}

func percentDecode(s string, decodes func(byte) bool) string {
	if !strings.Contains(s, "%") {
		return s
	}
	var out strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]) {
			b := unhex(s[i+1])<<4 | unhex(s[i+2])
			if decodes(b) {
				out.WriteByte(b)
				i += 2
				continue
			}
		}
		out.WriteByte(s[i])
	}
	return out.String()
}

func isHex(c byte) bool {
	return ('0' <= c && c <= '9') || ('a' <= c && c <= 'f') || ('A' <= c && c <= 'F')
}

func unhex(c byte) byte {
	switch {
	case c >= 'a':
		return c - 'a' + 10
	case c >= 'A':
		return c - 'A' + 10
	default:
		return c - '0'
	}
}

func withoutNamespaceParams(rawQuery string) string {
	return queryWithout(rawQuery, func(pair string) bool { return isNamespaceParam(paramNameOf(pair)) })
}

// queryWithout leaves every byte of the pairs it keeps as the visitor sent it.
func queryWithout(rawQuery string, drops func(pair string) bool) string {
	if rawQuery == "" {
		return rawQuery
	}
	var kept []string
	for _, pair := range strings.Split(rawQuery, "&") {
		if !drops(pair) {
			kept = append(kept, pair)
		}
	}
	return strings.Join(kept, "&")
}

func contains(list []string, value string) bool {
	for _, each := range list {
		if each == value {
			return true
		}
	}
	return false
}
