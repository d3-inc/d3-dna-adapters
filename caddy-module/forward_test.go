package dna

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestForwardsEveryHeaderButTheNeverForwarded(t *testing.T) {
	header := http.Header{}
	for _, name := range []string{"Authorization", "Proxy-Authorization", "Cookie", "Connection", "Mcp-Param-Dna-Key",
		"Cf-Access-Client-Secret", "X-Vercel-Oidc-Token"} {
		header.Set(name, "secret")
	}
	header.Add("X-Repeated", "a")
	header.Add("X-Repeated", "b")

	sent := forwardAll(header, exclusions{}, namesLists{})

	if len(sent.headers) != 1 || sent.headers["x-repeated"] != "a, b" {
		t.Fatalf("forwarded %v", sent.headers)
	}
}

func TestDropsAValuePastItsOwnCap(t *testing.T) {
	header := http.Header{}
	header.Set("Accept", strings.Repeat("a", 257))
	header.Set("Payment-Signature", strings.Repeat("p", 4096))

	sent := forwardAll(header, exclusions{}, namesLists{})

	if _, kept := sent.headers["accept"]; kept || len(sent.headers["payment-signature"]) != 4096 {
		t.Fatalf("forwarded %v", sent.headers)
	}
	if len(sent.droppedHeaders) != 1 || sent.droppedHeaders[0] != "accept" {
		t.Fatalf("dropped %v", sent.droppedHeaders)
	}
}

func TestDropsTheLongestFirstPastTheTotal(t *testing.T) {
	header := http.Header{}
	for i := 0; i < 8; i++ {
		header.Set(fmt.Sprintf("x-h%d", i), strings.Repeat("v", 2000))
	}
	header.Set("x-h3-longest", strings.Repeat("v", 2048))
	header.Set("x-too-long", strings.Repeat("v", 2049))

	sent := forwardAll(header, exclusions{}, namesLists{})

	if strings.Join(sent.droppedHeaders, ",") != "x-too-long,x-h3-longest" {
		t.Fatalf("dropped %v", sent.droppedHeaders)
	}
	if len(sent.headers) != 8 {
		t.Fatalf("kept %d", len(sent.headers))
	}
}

func TestKeepsOurCookiesOutsideTheSharedCaps(t *testing.T) {
	var jar, asked []string
	for i := 0; i < 300; i++ {
		asked = append(asked, fmt.Sprintf("c%d", i))
		jar = append(jar, fmt.Sprintf("c%d=%s", i, strings.Repeat("v", 100)))
	}
	for i := 0; i < 12; i++ {
		jar = append(jar, fmt.Sprintf("__Host-d3x%d=1", i))
	}
	jar = append(jar, "__Host-d3visitor=v", "__Host-d3pay=s")
	header := http.Header{"Cookie": {strings.Join(jar, "; ")}}

	sent := forwardAll(header, exclusions{}, namesLists{Cookies: asked})

	if sent.cookies[visitorHostCookie] != "v" {
		t.Fatal("the visitor id was crowded out")
	}
	if _, sent := sent.cookies[paySessionCookie]; sent {
		t.Fatal("the pay session rode the cookie map")
	}
	ours := 0
	for name := range sent.cookies {
		if strings.HasPrefix(name, "__Host-d3x") {
			ours++
		}
	}
	if ours != namespaceMaxCookies {
		t.Fatalf("kept %d names wearing our prefix, want %d", ours, namespaceMaxCookies)
	}
	for _, name := range sent.droppedCookies {
		if strings.HasPrefix(name, "__Host-d3") {
			t.Fatalf("named a dropped cookie of ours: %s", name)
		}
	}
	if len(sent.droppedCookies) != forwardedMaxNames || !sent.unlisted.Cookies {
		t.Fatalf("dropped %d, unlisted %v", len(sent.droppedCookies), sent.unlisted)
	}
}

func TestEchoesExclusionsUnderTheirCap(t *testing.T) {
	long := make([]string, forwardedMaxNames+1)
	for i := range long {
		long[i] = fmt.Sprintf("h%d", i)
	}

	excluded, unlisted := withheld(exclusions{headers: long}, namesFlags{})

	if len(excluded.Headers) != forwardedMaxNames || excluded.Cookies == nil || unlisted == nil || !unlisted.Headers {
		t.Fatalf("excluded %d, cookies %v, unlisted %v", len(excluded.Headers), excluded.Cookies, unlisted)
	}
	if exclusionOverflowWarning(exclusions{headers: long}) == "" {
		t.Fatal("no warning for an overlong list")
	}
	if excluded, unlisted := withheld(exclusions{}, namesFlags{}); excluded != nil || unlisted != nil {
		t.Fatal("a site with no exclusions echoed some")
	}
}

func TestReadsAnExclusionListOnce(t *testing.T) {
	names := parseNameList([]string{"A, b,,a", " c "}, true)
	if strings.Join(names, ",") != "a,b,c" {
		t.Fatalf("names %v", names)
	}
}

func TestSendsEachHeaderByteAsOneCharacter(t *testing.T) {
	if got := latin1("caf\xe9"); got != "caf\u00e9" {
		t.Fatalf("latin1 = %q", got)
	}
}
