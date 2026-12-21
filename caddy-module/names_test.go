package dna

import (
	"net/http"
	"testing"
)

func TestReadsCookieNamesAsABrowserDoes(t *testing.T) {
	cookies := cookiesOf(" a=1; b = 2 ;noequals; =empty; c=x=y")
	want := []cookiePair{{"a", "1"}, {"b", "2"}, {"c", "x=y"}}
	if len(cookies) != len(want) {
		t.Fatalf("cookies %v", cookies)
	}
	for i := range want {
		if cookies[i] != want[i] {
			t.Fatalf("cookie %d = %v, want %v", i, cookies[i], want[i])
		}
	}
}

func TestStripsEveryCookieOfOursAndKeepsTheSites(t *testing.T) {
	kept, left := withoutNamespaceCookies("a=1; __Host-d3person =x; __Secure-d3visitor=v; __Host-d3_acquisition=k; b=2")
	if !left || kept != "a=1; __Host-d3_acquisition=k; b=2" {
		t.Fatalf("kept %q", kept)
	}
	if _, left := withoutNamespaceCookies("__Host-d3pay=s"); left {
		t.Fatal("a jar of only ours left something")
	}
}

func TestStripsEveryParameterOfOursAsWritten(t *testing.T) {
	cases := map[string]string{
		"keep=1&d3pay_handoff=x&d3pay_browser=y": "keep=1",
		"d3pay%5Flater=1&keep=a%20b":             "keep=a%20b",
		"d3pay%5Flater%FF=1":                     "",
		"keep=1":                                 "keep=1",
		"d3pay_x":                                "",
	}
	for query, want := range cases {
		if got := withoutNamespaceParams(query); got != want {
			t.Errorf("withoutNamespaceParams(%q) = %q, want %q", query, got, want)
		}
	}
}

func TestReadsAQueryAsURLSearchParamsDoes(t *testing.T) {
	params := parseQuery("a=1&a=2&b=x+y&c=%41%zz&&d")
	got := map[string][]string{}
	for _, param := range params {
		got[param.name] = append(got[param.name], param.value)
	}
	if len(got["a"]) != 2 || got["b"][0] != "x y" || got["c"][0] != "A%zz" || got["d"][0] != "" {
		t.Fatalf("params %v", got)
	}
}

func TestPresentsAPaymentOnlyUnderTheCaps(t *testing.T) {
	header := http.Header{}
	header.Set("Payment-Authorization", string(make([]byte, ownCredentialMaxLen+1)))
	header.Set("Cookie", "__Host-d3pay=")
	if presentsPayment(header, "d3pay_handoff=short.sig") {
		t.Fatal("an oversized header, an empty cookie and a malformed handoff paid")
	}
	header.Set("Cookie", "__Host-d3pay=token")
	if !presentsPayment(header, "") {
		t.Fatal("our session cookie did not pay")
	}
}
