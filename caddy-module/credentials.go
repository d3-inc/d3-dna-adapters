package dna

import (
	"context"
	"net/http"
	"regexp"
	"strings"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

var paymentHeaderCaps = map[string]int{
	"payment-signature":     ownCredentialMaxLen,
	"x-payment":             ownCredentialMaxLen,
	"payment-authorization": ownCredentialMaxLen,
	paySessionHeader:        ownCredentialMaxLen,
}

// The browser-check pass and the mirrored DNA key never reach the origin either, but buy no paying budget.
var originStrippedHeaders = []string{
	"payment-signature", "x-payment", "payment-authorization", paySessionHeader, personPassHeader,
	"mcp-param-dna-key",
}

var base64URL = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

const (
	handoffIDLength        = 22
	handoffSignatureLength = 43
)

// presentsPayment checks presence under the caps and never decodes: a header, our cookie, or a handoff on the URL.
func presentsPayment(header http.Header, rawQuery string) bool {
	for name, limit := range paymentHeaderCaps {
		if value := strings.Join(header.Values(name), ", "); value != "" && len(value) <= limit {
			return true
		}
	}
	if session, ok := readCookie(cookieHeaderOf(header), paySessionCookie); ok && session != "" &&
		len(session) <= ownCredentialMaxLen {
		return true
	}
	return handoffInQuery(rawQuery)
}

func handoffInQuery(rawQuery string) bool {
	values := queryValues(parseQuery(rawQuery), payHandoffParam)
	return len(values) > 0 && isHandoffToken(values[0])
}

func isHandoffToken(token string) bool {
	id, signature, found := strings.Cut(token, ".")
	return found && len(id) == handoffIDLength && len(signature) == handoffSignatureLength &&
		base64URL.MatchString(id) && base64URL.MatchString(signature)
}

// stripForOrigin also strips Caddy's copy of the original request, which php_fastcgi reads for REQUEST_URI.
func stripForOrigin(r *http.Request) *http.Request {
	for _, name := range originStrippedHeaders {
		r.Header.Del(name)
	}
	if jar := cookieHeaderOf(r.Header); holdsNamespaceCookie(jar) {
		if kept, left := withoutNamespaceCookies(jar); left {
			r.Header.Set("Cookie", kept)
		} else {
			r.Header.Del("Cookie")
		}
	}
	return withEditedQuery(r, withoutNamespaceParams)
}

func withEditedQuery(r *http.Request, edit func(rawQuery string) string) *http.Request {
	if query := edit(r.URL.RawQuery); query != r.URL.RawQuery {
		r.URL.RawQuery = query
		r.URL.ForceQuery = false
		r.RequestURI = r.URL.RequestURI()
	}
	return withEditedOriginalQuery(r, edit)
}

// withEditedOriginalQuery edits the original's URL in place, which every placeholder reads, and hands on a copy
// whose RequestURI agrees. The `{http.request.orig_uri}` placeholder alone still reads the request as it arrived.
func withEditedOriginalQuery(r *http.Request, edit func(rawQuery string) string) *http.Request {
	original, ok := r.Context().Value(caddyhttp.OriginalRequestCtxKey).(http.Request)
	if !ok || original.URL == nil {
		return r
	}
	query := edit(original.URL.RawQuery)
	if query == original.URL.RawQuery {
		return r
	}
	original.URL.RawQuery = query
	original.URL.ForceQuery = false
	original.RequestURI = original.URL.RequestURI()
	return r.WithContext(context.WithValue(r.Context(), caddyhttp.OriginalRequestCtxKey, original))
}
