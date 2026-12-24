package dna

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
	"go.uber.org/zap"
)

type endpointCall struct {
	header  http.Header
	payload map[string]any
}

type endpointAnswer struct {
	status int
	body   string
	delay  time.Duration
}

// fakeEndpoint answers decision calls in order, repeating its last answer once the list runs out.
type fakeEndpoint struct {
	t       *testing.T
	server  *httptest.Server
	mu      sync.Mutex
	calls   []endpointCall
	answers []endpointAnswer
}

func newFakeEndpoint(t *testing.T, answers ...endpointAnswer) *fakeEndpoint {
	e := &fakeEndpoint{t: t, answers: answers}
	e.server = httptest.NewServer(http.HandlerFunc(e.serve))
	t.Cleanup(e.server.Close)
	return e
}

func (e *fakeEndpoint) serve(w http.ResponseWriter, r *http.Request) {
	var payload map[string]any
	_ = json.NewDecoder(r.Body).Decode(&payload)
	e.mu.Lock()
	e.calls = append(e.calls, endpointCall{header: r.Header.Clone(), payload: payload})
	answer := e.answers[min(len(e.calls), len(e.answers))-1]
	e.mu.Unlock()
	time.Sleep(answer.delay)
	w.WriteHeader(answer.status)
	_, _ = io.WriteString(w, answer.body)
}

func (e *fakeEndpoint) recorded() []endpointCall {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]endpointCall(nil), e.calls...)
}

func (e *fakeEndpoint) onlyCall() endpointCall {
	e.t.Helper()
	calls := e.recorded()
	if len(calls) != 1 {
		e.t.Fatalf("endpoint got %d calls, want 1", len(calls))
	}
	return calls[0]
}

func answered(body string) endpointAnswer { return endpointAnswer{status: http.StatusOK, body: body} }

const passAnswer = `{"action":"pass"}`

type testClock struct{ at time.Time }

func (c *testClock) now() time.Time           { return c.at }
func (c *testClock) advance(by time.Duration) { c.at = c.at.Add(by) }

type testSite struct {
	t        *testing.T
	handler  *Handler
	clock    *testClock
	draw     float64
	reached  []*http.Request
	bodies   []string
	response func(w http.ResponseWriter)
}

func newTestSite(t *testing.T, config Handler, endpoint *fakeEndpoint) *testSite {
	t.Helper()
	if endpoint != nil {
		url := endpoint.server.URL + "/v1/decision"
		config.Endpoint = &url
		config.APIKey = "test-key"
	}
	if err := config.Validate(); err != nil {
		t.Fatal(err)
	}
	if err := config.setup(zap.NewNop(), caddy.NewReplacer()); err != nil {
		t.Fatal(err)
	}
	site := &testSite{t: t, handler: &config, clock: &testClock{at: time.Unix(1_800_000_000, 0)}, draw: 0.5}
	config.now = site.clock.now
	config.random = func() float64 { return site.draw }
	return site
}

func (s *testSite) origin(w http.ResponseWriter, r *http.Request) error {
	body, _ := io.ReadAll(r.Body)
	s.reached = append(s.reached, r)
	s.bodies = append(s.bodies, string(body))
	if s.response != nil {
		s.response(w)
		return nil
	}
	_, _ = io.WriteString(w, "origin page")
	return nil
}

func (s *testSite) serve(r *http.Request) *httptest.ResponseRecorder {
	s.t.Helper()
	recorder := httptest.NewRecorder()
	if err := s.handler.ServeHTTP(recorder, r, caddyhttp.HandlerFunc(s.origin)); err != nil {
		s.t.Fatalf("ServeHTTP: %v", err)
	}
	return recorder
}

func (s *testSite) get(target string) *httptest.ResponseRecorder {
	return s.serve(httptest.NewRequest(http.MethodGet, target, nil))
}

func (s *testSite) onlyOriginRequest() *http.Request {
	s.t.Helper()
	if len(s.reached) != 1 {
		s.t.Fatalf("origin reached %d times, want 1", len(s.reached))
	}
	return s.reached[0]
}

func expectEdge(t *testing.T, response *httptest.ResponseRecorder, status int, mode string) {
	t.Helper()
	if response.Code != status || response.Header().Get(edgeHeader) != mode {
		t.Fatalf("got %d %q, want %d %q; body %s", response.Code, response.Header().Get(edgeHeader), status, mode,
			response.Body.String())
	}
}

func expectJSON(t *testing.T, response *httptest.ResponseRecorder, want string) {
	t.Helper()
	var got, expected any
	if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil {
		t.Fatalf("body is not JSON: %s", response.Body.String())
	}
	_ = json.Unmarshal([]byte(want), &expected)
	gotText, _ := json.Marshal(got)
	wantText, _ := json.Marshal(expected)
	if string(gotText) != string(wantText) {
		t.Fatalf("body %s, want %s", gotText, wantText)
	}
}

func payloadMap(t *testing.T, call endpointCall, field string) map[string]any {
	t.Helper()
	value, _ := call.payload[field].(map[string]any)
	return value
}

func TestPassesToTheOriginAndTagsIt(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)

	r := httptest.NewRequest(http.MethodGet, "https://Shop.Example/search?q=1", nil)
	r.Header.Set("User-Agent", "agent/1")
	r.Header.Set("Cookie", "site=1")
	response := site.serve(r)

	expectEdge(t, response, http.StatusOK, modePass)
	call := endpoint.onlyCall()
	if call.header.Get("Authorization") != "Bearer test-key" || call.header.Get("dna-adapter") != adapterName {
		t.Fatalf("call headers %v", call.header)
	}
	if call.header.Get(sampleRateHeader) != "" {
		t.Fatalf("a site that does not sample sent a rate")
	}
	for field, want := range map[string]any{"method": "GET", "url": "/search?q=1", "host": "shop.example",
		"adapterSet": float64(2), "headerSet": float64(2), "secure": true, "ip": "192.0.2.1"} {
		if call.payload[field] != want {
			t.Fatalf("payload %s = %v, want %v", field, call.payload[field], want)
		}
	}
	if payloadMap(t, call, "headers")["user-agent"] != "agent/1" || payloadMap(t, call, "held")["cookies"] == nil {
		t.Fatalf("payload forwarded %v", call.payload)
	}
	if _, sent := payloadMap(t, call, "headers")["cookie"]; sent {
		t.Fatal("the raw Cookie header was forwarded")
	}
}

func TestAnswersABlockWithoutReachingTheOrigin(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(`{"action":"block","ruleId":"r1","verdict":{"tier":"spoofed","identity":"x"}}`))
	site := newTestSite(t, Handler{}, endpoint)

	response := site.get("https://shop.example/")

	expectEdge(t, response, http.StatusForbidden, modeBlock)
	expectJSON(t, response, `{"blocked":true,"ruleId":"r1","tier":"spoofed","identity":"x"}`)
	if len(site.reached) != 0 {
		t.Fatal("a blocked request reached the origin")
	}
}

func TestFailsOpenWhenTheCallFails(t *testing.T) {
	cases := map[string]endpointAnswer{
		"a refused key":       {status: http.StatusUnauthorized, body: `{"error":"revoked"}`},
		"an unparseable body": answered(`not json`),
		"an unknown action":   answered(`{"action":"allow"}`),
		"a timeout":           {status: http.StatusOK, body: passAnswer, delay: 300 * time.Millisecond},
	}
	for name, answer := range cases {
		t.Run(name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answer)
			site := newTestSite(t, Handler{Timeout: caddy.Duration(50 * time.Millisecond)}, endpoint)

			expectEdge(t, site.get("https://shop.example/"), http.StatusOK, modeFailOpen)
			site.onlyOriginRequest()
		})
	}
}

func TestFailsClosedWhenTheSiteOptsIn(t *testing.T) {
	endpoint := newFakeEndpoint(t, endpointAnswer{status: http.StatusServiceUnavailable})
	site := newTestSite(t, Handler{FailMode: "closed"}, endpoint)

	response := site.get("https://shop.example/")

	expectEdge(t, response, http.StatusForbidden, modeFailClosed)
	expectJSON(t, response, `{"blocked":true}`)
	if len(site.reached) != 0 {
		t.Fatal("a failed-closed request reached the origin")
	}
}

func TestNeverFailsOpenOnAPayingRequest(t *testing.T) {
	endpoint := newFakeEndpoint(t, endpointAnswer{status: http.StatusServiceUnavailable})
	site := newTestSite(t, Handler{}, endpoint)

	r := httptest.NewRequest(http.MethodGet, "https://shop.example/paid", nil)
	r.Header.Set("Payment-Signature", "sig")
	response := site.serve(r)

	expectEdge(t, response, http.StatusBadGateway, modeFailClosed)
	expectJSON(t, response, `{"error":"payment_unavailable"}`)
	if response.Header().Get("Cache-Control") != "no-store" || len(site.reached) != 0 {
		t.Fatal("a paying request was not failed closed")
	}
}

func TestGivesAPayingRequestTheLongerBudget(t *testing.T) {
	slow := endpointAnswer{status: http.StatusOK, body: passAnswer, delay: 200 * time.Millisecond}
	config := Handler{Timeout: caddy.Duration(50 * time.Millisecond), PaymentTimeout: caddy.Duration(5 * time.Second)}

	t.Run("paying", func(t *testing.T) {
		site := newTestSite(t, config, newFakeEndpoint(t, slow))
		expectEdge(t, site.get("https://shop.example/a?d3pay_handoff="+validHandoff), http.StatusOK, modePass)
	})
	t.Run("not paying", func(t *testing.T) {
		site := newTestSite(t, config, newFakeEndpoint(t, slow))
		expectEdge(t, site.get("https://shop.example/a"), http.StatusOK, modeFailOpen)
	})
}

var validHandoff = strings.Repeat("a", handoffIDLength) + "." + strings.Repeat("b", handoffSignatureLength)

func credentialRequest() *http.Request {
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/a?keep=1&d3pay_handoff="+validHandoff+"&d3pay_browser=x", nil)
	for _, name := range []string{"Payment-Signature", "X-Payment", "Payment-Authorization", "D3pay-Session",
		"D3pay-Person", "Mcp-Param-Dna-Key"} {
		r.Header.Set(name, "v")
	}
	r.Header.Set("Cookie", "site=1; __Host-d3pay=s; __Host-d3person =p; __Host-d3visitor=v; other=2")
	return r
}

func expectNoCredentials(t *testing.T, r *http.Request) {
	t.Helper()
	for _, name := range originStrippedHeaders {
		if r.Header.Get(name) != "" {
			t.Fatalf("origin received %s", name)
		}
	}
	if got := r.Header.Get("Cookie"); got != "site=1; other=2" {
		t.Fatalf("origin cookie %q", got)
	}
	if r.URL.RawQuery != "keep=1" || r.RequestURI != "/a?keep=1" {
		t.Fatalf("origin URL %q %q", r.URL.RawQuery, r.RequestURI)
	}
}

func TestKeepsOurCredentialsOffTheOrigin(t *testing.T) {
	cases := map[string]struct {
		answer  endpointAnswer
		request func() *http.Request
		mode    string
	}{
		"on a pass":          {answered(passAnswer), credentialRequest, modePass},
		"when it fails open": {endpointAnswer{status: http.StatusBadGateway}, credentialRequestWithoutPayment, modeFailOpen},
	}
	for name, each := range cases {
		t.Run(name, func(t *testing.T) {
			site := newTestSite(t, Handler{}, newFakeEndpoint(t, each.answer))

			expectEdge(t, site.serve(each.request()), http.StatusOK, each.mode)
			expectNoCredentials(t, site.onlyOriginRequest())
		})
	}
}

func TestStripsOurNamesWithDNAOff(t *testing.T) {
	site := newTestSite(t, Handler{}, nil)

	response := site.serve(credentialRequest())

	expectEdge(t, response, http.StatusOK, modeDisabled)
	expectNoCredentials(t, site.onlyOriginRequest())
}

func TestStripsOurParametersFromCaddysOriginalRequest(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, answered(passAnswer)))
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/a?keep=1&d3pay_handoff=x", nil)
	originalURL := *r.URL
	original := http.Request{Method: r.Method, RequestURI: r.RequestURI, URL: &originalURL}
	r = r.WithContext(context.WithValue(r.Context(), caddyhttp.OriginalRequestCtxKey, original))

	site.serve(r)

	kept := site.onlyOriginRequest().Context().Value(caddyhttp.OriginalRequestCtxKey).(http.Request)
	if kept.URL.RawQuery != "keep=1" || kept.RequestURI != "/a?keep=1" {
		t.Fatalf("original request kept %q %q", kept.URL.RawQuery, kept.RequestURI)
	}
}

func TestForwardsOurCookiesUnderTheirOwnHeaders(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/", nil)
	r.Header.Set("Cookie", "__Host-d3pay=session; __Host-d3person=pass; __Host-d3visitor=v")

	site.serve(r)

	call := endpoint.onlyCall()
	headers, cookies := payloadMap(t, call, "headers"), payloadMap(t, call, "cookies")
	if headers[paySessionHeader] != "session" || headers[personPassHeader] != "pass" || cookies[visitorHostCookie] != "v" {
		t.Fatalf("payload %v %v", headers, cookies)
	}
	if _, sent := cookies[paySessionCookie]; sent {
		t.Fatal("the pay session rode the cookie map")
	}
}

func TestForwardsOurCredentialCookiesUpToTheirCap(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)
	atCap, pastCap := strings.Repeat("s", ownCredentialMaxLen), strings.Repeat("p", ownCredentialMaxLen+1)
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/", nil)
	r.Header.Set("Cookie", "__Host-d3pay="+atCap+"; __Host-d3person="+pastCap)

	site.serve(r)

	headers := payloadMap(t, endpoint.onlyCall(), "headers")
	if headers[paySessionHeader] != atCap {
		t.Fatal("a session at its cap was not forwarded")
	}
	if _, sent := headers[personPassHeader]; sent {
		t.Fatal("a pass past its cap was forwarded")
	}
}

func TestAnswersAPaymentInstructionVerbatim(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(`{"action":"pass","payment":{"status":402,"body":"{\"price\":1}",
		"headers":{"payment-required":"abc","bad header":"x","x-ok":"bad\u0001","content-length":"9"},
		"setCookies":["a=1","b=2","c=3"]}}`))
	site := newTestSite(t, Handler{}, endpoint)

	response := site.get("https://shop.example/paid")

	expectEdge(t, response, http.StatusPaymentRequired, modePaymentRequired)
	expectJSON(t, response, `{"price":1}`)
	header := response.Header()
	if header.Get("Payment-Required") != "abc" || header.Get("Cache-Control") != "no-store" ||
		header.Get("X-Ok") != "" || header.Get("Bad Header") != "" || header.Get("Content-Type") != jsonContentType {
		t.Fatalf("answer headers %v", header)
	}
	if cookies := header.Values("Set-Cookie"); len(cookies) != 2 || cookies[0] != "a=1" || cookies[1] != "b=2" {
		t.Fatalf("answer cookies %v", cookies)
	}
	if len(site.reached) != 0 {
		t.Fatal("an answered request reached the origin")
	}
}

func TestAnswersARedirectWithNoBodyOrType(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(`{"action":"pass","payment":{"status":302,"body":"x","headers":{"location":"/pay"}}}`))
	site := newTestSite(t, Handler{}, endpoint)

	response := site.get("https://shop.example/paid")

	expectEdge(t, response, http.StatusFound, modePaymentRedirect)
	if response.Body.Len() != 0 || response.Header().Get("Content-Type") != "" || response.Header().Get("Location") != "/pay" {
		t.Fatalf("redirect %v %q", response.Header(), response.Body.String())
	}
}

func TestPutsAReceiptOnTheOriginResponse(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(`{"action":"pass","payment":{"headers":{"payment-response":"r","set-cookie":"__Host-d3pay=t"},"setCookies":["__Host-d3visitor=v"]}}`))
	site := newTestSite(t, Handler{}, endpoint)
	site.response = func(w http.ResponseWriter) {
		w.Header().Set("Set-Cookie", "site=1")
		w.Header().Set("Cache-Control", "public, max-age=60")
		_, _ = io.WriteString(w, "page")
	}

	response := site.get("https://shop.example/paid")

	expectEdge(t, response, http.StatusOK, modePass)
	header := response.Header()
	cookies := header.Values("Set-Cookie")
	if len(cookies) != 3 || cookies[0] != "site=1" || cookies[1] != "__Host-d3pay=t" || cookies[2] != "__Host-d3visitor=v" {
		t.Fatalf("cookies %v", cookies)
	}
	if header.Get("Payment-Response") != "r" || header.Get("Cache-Control") != "private, max-age=60" {
		t.Fatalf("receipt headers %v", header)
	}
}

func TestPutsAReceiptOnAnAnswerCaddyWritesForTheOrigin(t *testing.T) {
	paidPass := answered(`{"action":"pass","payment":{"headers":{"payment-response":"r"},"setCookies":["__Host-d3visitor=v"]}}`)
	originDown := caddyhttp.Error(http.StatusBadGateway, errors.New("origin down"))
	cases := map[string]struct {
		origin caddyhttp.HandlerFunc
		want   error
	}{
		"an error before any answer": {func(http.ResponseWriter, *http.Request) error { return originDown }, originDown},
		"no handler that answers":    {func(http.ResponseWriter, *http.Request) error { return nil }, nil},
		"an error after the answer": {func(w http.ResponseWriter, _ *http.Request) error {
			w.WriteHeader(http.StatusOK)
			return originDown
		}, originDown},
	}
	for name, each := range cases {
		t.Run(name, func(t *testing.T) {
			site := newTestSite(t, Handler{}, newFakeEndpoint(t, paidPass))
			recorder := httptest.NewRecorder()

			err := site.handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "https://shop.example/paid", nil), each.origin)

			if !errors.Is(err, each.want) {
				t.Fatalf("error %v, want %v", err, each.want)
			}
			header := recorder.Header()
			if header.Get("Payment-Response") != "r" || header.Get("Cache-Control") != "private" ||
				header.Get(edgeHeader) != modePass || len(header.Values("Set-Cookie")) != 1 {
				t.Fatalf("headers %v", header)
			}
		})
	}
}

func TestComputesTheContentDigestItself(t *testing.T) {
	cases := map[string]struct {
		method, body, claim string
		want                any
	}{
		"a body overwrites a forged claim": {"POST", "hello", "sha-256=:forged:", sha256ContentDigest([]byte("hello"))},
		"an empty body overwrites a claim": {"GET", "", "sha-256=:forged:", sha256ContentDigest(nil)},
		"no body and no claim adds none":   {"POST", "", "", nil},
	}
	for name, each := range cases {
		t.Run(name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(passAnswer))
			site := newTestSite(t, Handler{}, endpoint)
			r := httptest.NewRequest(each.method, "https://shop.example/a", strings.NewReader(each.body))
			if each.claim != "" {
				r.Header.Set("Content-Digest", each.claim)
			}

			site.serve(r)

			if got := payloadMap(t, endpoint.onlyCall(), "headers")[contentDigestHeader]; got != each.want {
				t.Fatalf("digest %v, want %v", got, each.want)
			}
			if site.bodies[0] != each.body {
				t.Fatalf("origin body %q", site.bodies[0])
			}
		})
	}
}

func TestDropsTheClaimOfABodyTooLargeToHash(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)
	large := strings.Repeat("x", bufferedBodyMaxBytes+10)
	r := httptest.NewRequest(http.MethodPost, "https://shop.example/upload", strings.NewReader(large))
	r.Header.Set("Content-Digest", "sha-256=:forged:")

	site.serve(r)

	call := endpoint.onlyCall()
	if _, sent := payloadMap(t, call, "headers")[contentDigestHeader]; sent {
		t.Fatal("an unchecked claim was forwarded")
	}
	if dropped, _ := call.payload["droppedHeaders"].([]any); len(dropped) != 1 || dropped[0] != contentDigestHeader {
		t.Fatalf("dropped %v", call.payload["droppedHeaders"])
	}
	if site.bodies[0] != large {
		t.Fatal("the origin did not receive the whole body")
	}
}

func TestSamplesAtTheSiteRate(t *testing.T) {
	t.Run("drawn out", func(t *testing.T) {
		endpoint := newFakeEndpoint(t, answered(passAnswer))
		site := newTestSite(t, Handler{SampleRate: ptr(0.25)}, endpoint)
		site.draw = 0.9
		site.get("https://shop.example/")

		expectEdge(t, site.serve(credentialRequestWithoutPayment()), http.StatusOK, modeUnsampled)
		if len(endpoint.recorded()) != 1 {
			t.Fatal("an unsampled request was sent")
		}
		expectNoCredentials(t, site.reached[1])
	})
	t.Run("drawn in", func(t *testing.T) {
		endpoint := newFakeEndpoint(t, answered(passAnswer))
		site := newTestSite(t, Handler{SampleRate: ptr(0.25)}, endpoint)
		site.draw = 0.1
		site.get("https://shop.example/")

		site.get("https://shop.example/")
		if got := endpoint.recorded()[1].header.Get(sampleRateHeader); got != "0.25" {
			t.Fatalf("rate %q", got)
		}
	})
	for name, prepare := range map[string]func(*http.Request){
		"a paying request": func(r *http.Request) { r.Header.Set("X-Payment", "p") },
		"a signed request": func(r *http.Request) { r.Header.Set("Signature-Input", "sig=()") },
		"DNA's own path":   func(r *http.Request) { r.URL.Path = "/.well-known/d3/pay"; r.RequestURI = r.URL.Path },
	} {
		t.Run("always sends "+name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(passAnswer))
			site := newTestSite(t, Handler{SampleRate: ptr(0.25)}, endpoint)
			site.draw = 0.9
			r := httptest.NewRequest(http.MethodGet, "https://shop.example/a", nil)
			prepare(r)

			site.serve(r)
			if got := endpoint.onlyCall().header.Get(sampleRateHeader); got != "1" {
				t.Fatalf("rate %q", got)
			}
		})
	}
}

func credentialRequestWithoutPayment() *http.Request {
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/a?keep=1&d3pay_browser=x", nil)
	r.Header.Set("D3pay-Person", "v")
	r.Header.Set("Mcp-Param-Dna-Key", "k")
	r.Header.Set("Cookie", "site=1; __Host-d3person=p; __Secure-d3visitor=v; other=2")
	return r
}

func TestPassesACertificateChallengeWithoutACall(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(`{"action":"block"}`))
	site := newTestSite(t, Handler{}, endpoint)

	expectEdge(t, site.get("https://shop.example/.well-known/acme-challenge/token"), http.StatusOK, modePass)
	if len(endpoint.recorded()) != 0 {
		t.Fatal("a certificate challenge took the call")
	}
}

func TestSendsTheClientIPCaddyResolvedFromATrustedProxy(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/", nil)
	r = r.WithContext(context.WithValue(r.Context(), caddyhttp.VarsCtxKey,
		map[string]any{caddyhttp.ClientIPVarKey: "203.0.113.7"}))

	site.serve(r)

	if ip := endpoint.onlyCall().payload["ip"]; ip != "203.0.113.7" {
		t.Fatalf("payload ip %v, want the resolved client", ip)
	}
}

func TestTakesTheCallForAPathThatOnlyStartsAsACertificateChallenge(t *testing.T) {
	for _, target := range []string{
		"https://shop.example/.well-known/acme-challenge/../../paid",
		"https://shop.example/.well-known/acme-challenge/%2e%2e/%2e%2e/paid",
		"https://shop.example/.well-known/acme-challenge/..%2f..%2fpaid",
	} {
		t.Run(target, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(`{"action":"block"}`))
			site := newTestSite(t, Handler{}, endpoint)

			expectEdge(t, site.get(target), http.StatusForbidden, modeBlock)
			if len(site.reached) != 0 {
				t.Fatal("the origin was reached without a decision")
			}
		})
	}
}

func TestSendsExclusionsAndWithholdsTheirValues(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(passAnswer))
	site := newTestSite(t, Handler{ExcludeHeaders: []string{"X-Secret, x-other"}, ExcludeCookies: []string{"session"}}, endpoint)
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/", nil)
	r.Header.Set("X-Secret", "s")
	r.Header.Set("Cookie", "session=s; site=1")

	site.serve(r)

	call := endpoint.onlyCall()
	if _, sent := payloadMap(t, call, "headers")["x-secret"]; sent {
		t.Fatal("an excluded header was sent")
	}
	if _, sent := payloadMap(t, call, "cookies")["session"]; sent {
		t.Fatal("an excluded cookie was sent")
	}
	excluded, _ := json.Marshal(call.payload["excluded"])
	if string(excluded) != `{"cookies":["session"],"headers":["x-secret","x-other"]}` {
		t.Fatalf("excluded %s", excluded)
	}
}

func ptr[T any](value T) *T { return &value }
