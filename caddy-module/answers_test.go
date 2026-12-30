package dna

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDropsAnAnswerHeaderItCannotCarrySafely(t *testing.T) {
	safe := headerSafeAnswerHeaders(map[string]string{
		"x-ok":              "fine",
		"bad name":          "x",
		"x-control":         "a\r\nb",
		"x-empty":           "",
		"x-long":            strings.Repeat("v", 8193),
		"Content-Length":    "9",
		"transfer-encoding": "chunked",
	})
	if len(safe) != 1 || safe["x-ok"] != "fine" {
		t.Fatalf("kept %v", safe)
	}
}

func TestKeepsAtMostTwoSafeSetCookies(t *testing.T) {
	cookies := headerSafeSetCookies([]string{"a=1\n", "b=2", "c=3", "d=4"})
	if strings.Join(cookies, ",") != "b=2,c=3" {
		t.Fatalf("cookies %v", cookies)
	}
}

func TestAnswersAStatusNoResponseCanCarryAsFailingClosed(t *testing.T) {
	for _, status := range []int{0, 42, 101, 600} {
		recorder := httptest.NewRecorder()
		writePaymentAnswer(recorder, &paymentInstruction{status: status, hasStatus: true})
		if recorder.Code != http.StatusBadGateway || recorder.Header().Get(edgeHeader) != modeFailClosed {
			t.Fatalf("status %d answered %d %q", status, recorder.Code, recorder.Header().Get(edgeHeader))
		}
	}
}

func TestTagsAnAnswerByItsStatus(t *testing.T) {
	cases := map[int]string{402: modePaymentRequired, 302: modePaymentRedirect, 200: modePaymentStub, 500: modeFailClosed}
	for status, want := range cases {
		if got := paymentEdgeMode(status); got != want {
			t.Errorf("paymentEdgeMode(%d) = %q, want %q", status, got, want)
		}
	}
}

func TestNarrowsTheOriginsCachingToPrivate(t *testing.T) {
	cases := map[string]string{
		"":                     "private",
		"public, max-age=60":   "private, max-age=60",
		"max-age=60":           "private, max-age=60",
		"no-store":             "no-store",
		"Private, max-age=1":   "Private, max-age=1",
		`private="set-cookie"`: `private, private="set-cookie"`,
	}
	for origin, want := range cases {
		var values []string
		if origin != "" {
			values = []string{origin}
		}
		if got := privateCacheControl(values); got != want {
			t.Errorf("privateCacheControl(%q) = %q, want %q", origin, got, want)
		}
	}
}

func TestAppendsToTheOriginsCookiesAndCORSListRatherThanReplacingThem(t *testing.T) {
	header := http.Header{}
	header.Set("Set-Cookie", "site=1")
	header.Set("Access-Control-Expose-Headers", "x-site")
	header.Set("Payment-Response", "old")

	receiptHeaders(&paymentInstruction{headers: map[string]string{
		"set-cookie": "ours=1", "access-control-expose-headers": "payment-response", "payment-response": "new",
	}})(header)

	if strings.Join(header.Values("Set-Cookie"), ",") != "site=1,ours=1" ||
		strings.Join(header.Values("Access-Control-Expose-Headers"), ",") != "x-site,payment-response" ||
		strings.Join(header.Values("Payment-Response"), ",") != "new" {
		t.Fatalf("headers %v", header)
	}
}

func TestAddsNothingToAPassWithoutAReceipt(t *testing.T) {
	if receiptHeaders(nil) != nil || receiptHeaders(&paymentInstruction{headers: map[string]string{"bad name": "x"}}) != nil {
		t.Fatal("a pass without a safe receipt changed the origin's response")
	}
}

func TestTagsTheOriginResponseOverTheOriginsOwnTag(t *testing.T) {
	recorder := httptest.NewRecorder()
	writer := newTaggedWriter(recorder, newVisit(http.MethodGet, "/"), originPass{mode: modePass})
	writer.Header().Add(edgeHeader, "forged")
	writer.WriteHeader(http.StatusTeapot)

	if got := recorder.Header().Values(edgeHeader); len(got) != 1 || got[0] != modePass {
		t.Fatalf("tag %v", got)
	}
}

func TestLetsAnInstructionSetItsOwnCachingAsTheOtherAdaptersDo(t *testing.T) {
	recorder := httptest.NewRecorder()

	writePaymentAnswer(recorder, &paymentInstruction{status: 402, headers: map[string]string{"cache-control": "private, no-store"}})

	if got := recorder.Header().Values("Cache-Control"); len(got) != 1 || got[0] != "private, no-store" {
		t.Fatalf("cache-control %v", got)
	}
}
