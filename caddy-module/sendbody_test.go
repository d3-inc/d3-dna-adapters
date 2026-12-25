package dna

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

const sendBodyProfile = `{"id":"p2","rules":[],"sendBody":[{"path":{"op":"prefix","value":"/api"},"method":["POST"]}]}`

const passWithSendBody = `{"action":"pass","profile":` + sendBodyProfile + `}`

func apiPost(body string) *http.Request {
	return httptest.NewRequest(http.MethodPost, "https://shop.example/api/quote", strings.NewReader(body))
}

func base64Body(body string) map[string]any {
	return map[string]any{"base64": base64.StdEncoding.EncodeToString([]byte(body))}
}

func expectBodyField(t *testing.T, call endpointCall, want map[string]any) {
	t.Helper()
	got, sent := call.payload["body"]
	if want == nil {
		if sent {
			t.Fatal("an unasked call carried a body field")
		}
		return
	}
	if !reflect.DeepEqual(got, any(want)) {
		t.Fatalf("body field %.80v, want %.80v", got, want)
	}
}

func TestSendsTheBodyOfARequestTheProfileNames(t *testing.T) {
	atCap := strings.Repeat("\xff", bufferedBodyMaxBytes)
	cases := map[string]struct {
		body string
		want map[string]any
	}{
		"text":                      {"a=1&b=\u00e9", base64Body("a=1&b=\u00e9")},
		"bytes that are no text":    {"\x00\xff\xfe\r\n", base64Body("\x00\xff\xfe\r\n")},
		"an empty body":             {"", map[string]any{"base64": ""}},
		"a body at the cap":         {atCap, base64Body(atCap)},
		"a body one byte past it":   {atCap + "x", map[string]any{"omitted": "too-large"}},
		"a body many times the cap": {strings.Repeat("0123456", bufferedBodyMaxBytes), map[string]any{"omitted": "too-large"}},
	}
	for name, each := range cases {
		t.Run(name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(passWithSendBody), answered(passAnswer))
			site := newTestSite(t, Handler{}, endpoint)
			site.get("https://shop.example/")

			site.serve(apiPost(each.body))

			expectBodyField(t, endpoint.recorded()[1], each.want)
			if site.bodies[1] != each.body {
				t.Fatalf("origin got %d bytes, want %d", len(site.bodies[1]), len(each.body))
			}
		})
	}
}

func TestSendsNoBodyForARequestTheProfileDoesNotName(t *testing.T) {
	for name, r := range map[string]*http.Request{
		"another path":                      httptest.NewRequest(http.MethodPost, "https://shop.example/login", strings.NewReader("pw")),
		"another method":                    httptest.NewRequest(http.MethodPut, "https://shop.example/api/quote", strings.NewReader("a")),
		"a path it cannot read for certain": httptest.NewRequest(http.MethodPost, "https://shop.example/%61pi/quote", strings.NewReader("a")),
	} {
		t.Run(name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(passWithSendBody), answered(passAnswer))
			site := newTestSite(t, Handler{}, endpoint)
			site.get("https://shop.example/")

			site.serve(r)

			expectBodyField(t, endpoint.recorded()[1], nil)
		})
	}
}

func TestSendsTheBodyOnTheExtraCallWhenItIsAskedFor(t *testing.T) {
	cases := map[string]struct {
		first string
		want  map[string]any
	}{
		"again asks":                       {`{"action":"pass","again":{"send":["body"]}}`, base64Body("a=1")},
		"again asks beside unknown names":  {`{"action":"pass","again":{"send":["tls",1,"body"]}}`, base64Body("a=1")},
		"the profile it carried asks":      {`{"action":"pass","again":{},"profile":` + sendBodyProfile + `}`, base64Body("a=1")},
		"nothing asks":                     {`{"action":"pass","again":{}}`, nil},
		"again names only what is unknown": {`{"action":"pass","again":{"send":["tls"]}}`, nil},
		"a send that is not a list":        {`{"action":"pass","again":{"send":"body"}}`, nil},
	}
	for name, each := range cases {
		t.Run(name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(each.first), answered(passAnswer))
			site := newTestSite(t, Handler{}, endpoint)

			expectEdge(t, site.serve(apiPost("a=1")), http.StatusOK, modePass)

			calls := endpoint.recorded()
			if len(calls) != 2 {
				t.Fatalf("calls %d, want 2", len(calls))
			}
			expectBodyField(t, calls[0], nil)
			expectBodyField(t, calls[1], each.want)
			if site.bodies[0] != "a=1" {
				t.Fatalf("origin body %q", site.bodies[0])
			}
		})
	}
}

func TestKeepsEveryBodyBackWhenTheSiteSwitchesItOff(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passWithSendBody),
		answered(`{"action":"pass","again":{"send":["body"]}}`), answered(passAnswer))
	site := newTestSite(t, Handler{SendBody: ptr(false)}, endpoint)
	site.get("https://shop.example/")

	site.serve(apiPost("secret"))

	calls := endpoint.recorded()
	if len(calls) != 3 {
		t.Fatalf("calls %d, want 3", len(calls))
	}
	for _, call := range calls {
		expectBodyField(t, call, map[string]any{"omitted": "site"})
	}
	if site.bodies[1] != "secret" {
		t.Fatalf("origin body %q", site.bodies[1])
	}
}

func TestRefusesMoreWantedBodiesThanTheLimit(t *testing.T) {
	match := `{"path":{"op":"prefix","value":"/api"}}`
	for count, want := range map[int]bool{profileMaxSendBody: true, profileMaxSendBody + 1: false} {
		list := strings.TrimSuffix(strings.Repeat(match+",", count), ",")
		if got := profileFrom(t, `{"id":"a","rules":[],"sendBody":[`+list+`]}`) != nil; got != want {
			t.Errorf("%d matches: accepted %v, want %v", count, got, want)
		}
	}
}
