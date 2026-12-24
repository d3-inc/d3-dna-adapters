package dna

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

const sendValuesProfile = `{"id":"p4","rules":[],"sendValues":{"headers":["x-api-key"],"cookies":["tier"]}}`

func requestWithSiteCredentials() *http.Request {
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/", nil)
	r.Header.Set("X-Api-Key", "k3y")
	r.Header.Set("Cookie", "tier=gold; session=s3cret")
	return r
}

func expectHeldAndSent(t *testing.T, call endpointCall, held any, key, tier any) {
	t.Helper()
	if got := call.payload["held"]; !reflect.DeepEqual(got, held) {
		t.Fatalf("held %v, want %v", got, held)
	}
	if got := payloadMap(t, call, "headers")["x-api-key"]; got != key {
		t.Fatalf("x-api-key %v, want %v", got, key)
	}
	cookies := payloadMap(t, call, "cookies")
	if cookies["tier"] != tier || cookies["session"] != nil {
		t.Fatalf("cookies %v, want tier %v alone", cookies, tier)
	}
}

func expectOriginGotCredentials(t *testing.T, site *testSite) {
	t.Helper()
	for _, r := range site.reached {
		if r.Header.Get("X-Api-Key") != "k3y" || r.Header.Get("Cookie") != "tier=gold; session=s3cret" {
			t.Fatalf("origin got %v", r.Header)
		}
	}
}

var (
	allHeld    = map[string]any{"headers": []any{"x-api-key"}, "cookies": []any{"tier", "session"}}
	unaskedFor = map[string]any{"headers": []any{}, "cookies": []any{"session"}}
)

func TestHoldsCredentialValuesUntilTheProfileNamesThem(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(`{"action":"pass","profile":`+sendValuesProfile+`}`), answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)

	for range 3 {
		expectEdge(t, site.serve(requestWithSiteCredentials()), http.StatusOK, modePass)
	}

	calls := endpoint.recorded()
	expectHeldAndSent(t, calls[0], allHeld, nil, nil)
	expectHeldAndSent(t, calls[1], unaskedFor, "k3y", "gold")
	expectHeldAndSent(t, calls[2], unaskedFor, "k3y", "gold")
	expectOriginGotCredentials(t, site)
}

func TestSendsTheValuesAnAgainNamesOnThatCallAlone(t *testing.T) {
	endpoint := newFakeEndpoint(t,
		answered(`{"action":"pass","again":{"send":["values"],"values":{"headers":["x-api-key"],"cookies":["tier"]}}}`),
		answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)

	site.serve(requestWithSiteCredentials())
	site.serve(requestWithSiteCredentials())

	calls := endpoint.recorded()
	if len(calls) != 3 {
		t.Fatalf("calls %d, want 3", len(calls))
	}
	expectHeldAndSent(t, calls[0], allHeld, nil, nil)
	expectHeldAndSent(t, calls[1], unaskedFor, "k3y", "gold")
	expectHeldAndSent(t, calls[2], allHeld, nil, nil)
	if calls[0].payload["again"] != nil || calls[1].payload["again"] != true || calls[2].payload["again"] != nil {
		t.Fatalf("only the second call answers an again: %v", calls)
	}
	expectOriginGotCredentials(t, site)
}

func TestSendsTheValuesTheSiteNamesOnEveryCall(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passAnswer))
	site := newTestSite(t, Handler{SendHeaders: []string{"X-Api-Key"}, SendCookies: []string{"tier"}}, endpoint)

	site.serve(requestWithSiteCredentials())

	expectHeldAndSent(t, endpoint.onlyCall(), unaskedFor, "k3y", "gold")
}

func TestKeepsAnExcludedNameBackWhoeverAsks(t *testing.T) {
	endpoint := newFakeEndpoint(t,
		answered(`{"action":"pass","again":{"send":["values"],"values":{"headers":["x-api-key"],"cookies":["tier"]}},
			"profile":`+sendValuesProfile+`}`),
		answered(passAnswer))
	site := newTestSite(t, Handler{
		ExcludeHeaders: []string{"x-api-key"}, ExcludeCookies: []string{"tier"},
		SendHeaders: []string{"x-api-key"}, SendCookies: []string{"tier"},
	}, endpoint)

	site.serve(requestWithSiteCredentials())

	calls := endpoint.recorded()
	if len(calls) != 2 {
		t.Fatalf("calls %d, want 2", len(calls))
	}
	for _, call := range calls {
		expectHeldAndSent(t, call, unaskedFor, nil, nil)
	}
}

func TestLeavesHeldOutWhenNothingIs(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passAnswer))
	newTestSite(t, Handler{}, endpoint).get("https://shop.example/")

	if held, present := endpoint.onlyCall().payload["held"]; present {
		t.Fatalf("held %v", held)
	}
}

func TestReadsTheValuesOfAnAgainLeniently(t *testing.T) {
	numbered := make([]string, profileMaxSendValues+1)
	for i := range numbered {
		numbered[i] = "c" + strconv.Itoa(i)
	}
	cases := map[string]struct {
		again string
		want  namesLists
	}{
		"names it may not ask for are left out": {
			`{"send":["values"],"values":{"headers":["authorization",1,"X-Api-Key","x-api-key"],"cookies":["__Host-d3pay","tier"]}}`,
			namesLists{Headers: []string{"x-api-key"}, Cookies: []string{"tier"}},
		},
		"names past the limit are left out": {
			`{"send":["values"],"values":{"cookies":["__Host-d3pay","` + strings.Join(numbered, `","`) + `"]}}`,
			namesLists{Cookies: numbered[:profileMaxSendValues]},
		},
		"a kind that is not a list": {
			`{"send":["values"],"values":{"headers":"x-api-key","cookies":["tier"]}}`,
			namesLists{Cookies: []string{"tier"}},
		},
		"values that are not an object":    {`{"send":["values"],"values":["tier"]}`, namesLists{}},
		"no values":                        {`{"send":["values"]}`, namesLists{}},
		"values the send does not ask for": {`{"send":["body"],"values":{"cookies":["tier"]}}`, namesLists{}},
	}
	for name, each := range cases {
		t.Run(name, func(t *testing.T) {
			if got := againAsksForValues(decision{again: []byte(each.again)}); !reflect.DeepEqual(got, each.want) {
				t.Fatalf("asked for %v, want %v", got, each.want)
			}
		})
	}
}

func TestRefusesASendValuesNameTooLongToMatch(t *testing.T) {
	for length, want := range map[int]bool{256: true, 257: false} {
		raw := `{"id":"a","rules":[],"sendValues":{"cookies":["` + strings.Repeat("c", length) + `"]}}`
		if got := profileFrom(t, raw) != nil; got != want {
			t.Errorf("a name of %d: accepted %v, want %v", length, got, want)
		}
	}
}
