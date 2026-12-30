package dna

import (
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"
)

// applyRequestSteps edits what the origin gets, once DNA's credentials are off it.
func applyRequestSteps(r *http.Request, steps []planStep) *http.Request {
	applyRequestHeaderSteps(r.Header, steps)
	return withEditedQuery(r, func(query string) string { return queryAfter(query, steps) })
}

// afterSteps is the visitor's request as the relay gets it. The original stays as it came, for the origin to fall
// back on.
func (v relayedRequest) afterSteps(steps []planStep) relayedRequest {
	v.header = v.header.Clone()
	applyRequestHeaderSteps(v.header, steps)
	path, query, hasQuery := strings.Cut(v.requestURI, "?")
	if edited := queryAfter(query, steps); hasQuery && edited != query {
		v.requestURI = path
		if edited != "" {
			v.requestURI += "?" + edited
		}
	}
	return v
}

func applyRequestHeaderSteps(header http.Header, steps []planStep) {
	for _, step := range steps {
		switch step.do {
		case stepCookieRemove:
			removeCookie(header, step.name)
		case stepHeaderSet, stepHeaderAppend, stepHeaderRemove:
			removeLookalikes(header, step.name)
			applyHeaderStep(header, step)
		}
	}
}

// removeLookalikes drops a visitor's `x_dna_agent` where a step names `x-dna-agent`: PHP and other CGI origins read
// both as one variable, so the visitor's could stand in for DNA's.
func removeLookalikes(header http.Header, name string) {
	wanted := strings.ReplaceAll(name, "_", "-")
	for each := range header {
		if lowered := strings.ToLower(each); lowered != name && strings.ReplaceAll(lowered, "_", "-") == wanted {
			delete(header, each)
		}
	}
}

func removeCookie(header http.Header, name string) {
	jar := cookieHeaderOf(header)
	if _, held := firstOfEachCookie(jar)[name]; !held {
		return
	}
	if kept, left := cookieHeaderWithout(jar, func(each string) bool { return each == name }); left {
		header.Set("Cookie", kept)
	} else {
		header.Del("Cookie")
	}
}

func queryAfter(query string, steps []planStep) string {
	for _, step := range steps {
		if step.do == stepQueryRemove {
			query = queryWithout(query, func(pair string) bool { return decodedParamName(pair) == step.name })
		}
	}
	return query
}

// decodedParamName reads a name with a bad escape as it is written.
func decodedParamName(pair string) string {
	raw, _, _ := strings.Cut(pair, "=")
	if name, err := url.QueryUnescape(raw); err == nil && utf8.ValidString(name) {
		return name
	}
	return strings.ReplaceAll(raw, "+", " ")
}
