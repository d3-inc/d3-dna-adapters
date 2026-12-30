package dna

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRelayRequestVectors(t *testing.T) {
	var file struct {
		Requests []struct {
			Name         string            `json:"name"`
			Method       string            `json:"method"`
			URI          string            `json:"uri"`
			Headers      map[string]string `json:"headers"`
			Target       map[string]any    `json:"target"`
			Exclude      namesLists        `json:"exclude"`
			CarryAllowed bool              `json:"carryAllowed"`
			Sent         map[string]string `json:"sent"`
		} `json:"requests"`
	}
	readVectors(t, "relay.json", &file)
	if len(file.Requests) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Requests {
		t.Run(vector.Name, func(t *testing.T) {
			header := http.Header{}
			for name, value := range vector.Headers {
				header.Set(name, value)
			}
			target, ok := parseRelayTarget(vector.Target)
			if !ok {
				t.Fatalf("target refused: %v", vector.Target)
			}
			exclude := exclusions{headers: vector.Exclude.Headers, cookies: vector.Exclude.Cookies}
			endpoint := newRelayEndpoint("https://edge.example/v1/decision", "key", exclude, vector.CarryAllowed)
			visitor := relayedRequest{method: vector.Method, host: "www.example.com", requestURI: vector.URI,
				ip: "203.0.113.7", header: header}

			_, sent := lowercaseHeaders(endpoint.headersFor(visitor, target))

			if sent["authorization"] != "Bearer key" {
				t.Fatalf("authorization %q", sent["authorization"])
			}
			delete(sent, "authorization")
			if !reflect.DeepEqual(sent, vector.Sent) {
				t.Fatalf("sent %v\nwant %v", sent, vector.Sent)
			}
		})
	}
}

func TestRelayAnswerVectors(t *testing.T) {
	var file struct {
		Answers []struct {
			Name    string             `json:"name"`
			Status  int                `json:"status"`
			Headers headerLines        `json:"headers"`
			Served  map[string]*string `json:"served"`
		} `json:"answers"`
	}
	readVectors(t, "relay.json", &file)
	if len(file.Answers) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Answers {
		t.Run(vector.Name, func(t *testing.T) {
			response := &http.Response{StatusCode: vector.Status, Header: vector.Headers.header()}
			if got := isServedByDNA(response); got != (vector.Served != nil) {
				t.Fatalf("served = %v", got)
			}
			header := http.Header{}
			servedHeaders(header, response.Header)
			expectHeaders(t, header, vector.Served)
		})
	}
}

func TestRelayFallbackVectors(t *testing.T) {
	var file struct {
		Fallbacks []struct {
			Method string `json:"method"`
			OnFail string `json:"onFail"`
			Origin bool   `json:"origin"`
		} `json:"fallbacks"`
	}
	readVectors(t, "relay.json", &file)
	if len(file.Fallbacks) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Fallbacks {
		if got := mayServeOriginInstead(vector.Method, relayTarget{onFail: vector.OnFail}); got != vector.Origin {
			t.Errorf("%s under onFail %q: %v", vector.Method, vector.OnFail, got)
		}
	}
}

func TestRelaysOnlyOverHTTPSAndWithAKey(t *testing.T) {
	for _, each := range []struct{ decisionURL, apiKey, want string }{
		{"https://edge.example:8443/v1/decision?a=1", "k", "https://edge.example:8443/v1/relay"},
		{"http://edge.example/v1/decision", "k", ""},
		{"https://user:secret@edge.example/v1/decision", "k", ""},
		{"https://edge.example/v1/decision", "", ""},
		{"/v1/decision", "k", ""},
	} {
		got := ""
		if endpoint := newRelayEndpoint(each.decisionURL, each.apiKey, exclusions{}, false); endpoint != nil {
			got = endpoint.url
		}
		if got != each.want {
			t.Errorf("%s with key %q relays to %q, want %q", each.decisionURL, each.apiKey, got, each.want)
		}
	}
}

type relayCall struct {
	path   string
	method string
	header http.Header
	body   string
}

// fakeRelay is DNA's relay over TLS.
type fakeRelay struct {
	mu     sync.Mutex
	calls  []relayCall
	answer http.HandlerFunc
}

func withRelay(t *testing.T, site *testSite, answer http.HandlerFunc) *fakeRelay {
	t.Helper()
	relay := &fakeRelay{answer: answer}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		relay.mu.Lock()
		relay.calls = append(relay.calls, relayCall{r.URL.Path, r.Method, r.Header.Clone(), string(body)})
		relay.mu.Unlock()
		relay.answer(w, r)
	}))
	t.Cleanup(server.Close)
	site.handler.relay = newRelayEndpoint(server.URL+"/v1/decision", "test-key", site.handler.exclude,
		site.handler.RelayCarry != nil && *site.handler.RelayCarry)
	site.handler.relay.http.Transport.(*http.Transport).TLSClientConfig =
		server.Client().Transport.(*http.Transport).TLSClientConfig
	return relay
}

func (f *fakeRelay) recorded() []relayCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]relayCall(nil), f.calls...)
}

func servedMarkdown(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("X-D3-Relay", "served")
	w.Header().Set("Content-Type", "text/markdown")
	w.WriteHeader(http.StatusAccepted)
	_, _ = io.WriteString(w, "# hi")
}

func refusedRelay(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusServiceUnavailable)
	_, _ = io.WriteString(w, "internal detail")
}

func relayRule(more string) string {
	return `{"action":"pass","profile":{"id":"p1","rules":[{"id":"md","then":"relay","to":"markdown"` + more +
		`,"match":{"path":{"op":"prefix","value":"/docs"}}}]}}`
}

func newRelaySite(t *testing.T, config Handler, answers ...endpointAnswer) (*testSite, *fakeEndpoint) {
	t.Helper()
	endpoint := newFakeEndpoint(t, answers...)
	return newTestSite(t, config, endpoint), endpoint
}

func post(target, body string) *http.Request {
	return httptest.NewRequest(http.MethodPost, target, strings.NewReader(body))
}

func expectRelayed(t *testing.T, response *httptest.ResponseRecorder) {
	t.Helper()
	expectEdge(t, response, http.StatusAccepted, modeRelay)
	if response.Body.String() != "# hi" || response.Header().Get("X-D3-Relay") != "" ||
		response.Header().Get("Content-Type") != "text/markdown" {
		t.Fatalf("relayed %v %q", response.Header(), response.Body.String())
	}
}

func TestRelaysARequestAProfileRuleNamesWithNoCallAndNoOrigin(t *testing.T) {
	site, endpoint := newRelaySite(t, Handler{}, answered(relayRule("")))
	relay := withRelay(t, site, servedMarkdown)
	site.get("https://shop.example/")
	r := post("https://shop.example/docs/a?q=1", "body")
	r.Header.Set("Authorization", "Bearer site")
	r.Header.Set("Cookie", "session=1; __Host-d3pay=s")

	expectRelayed(t, site.serve(r))

	if len(endpoint.recorded()) != 1 || len(site.reached) != 1 {
		t.Fatalf("%d decision calls, origin reached %d times", len(endpoint.recorded()), len(site.reached))
	}
	call := relay.recorded()[0]
	if call.path != "/v1/relay" || call.method != http.MethodPost || call.body != "body" {
		t.Fatalf("relay got %+v", call)
	}
	expectHeaders(t, call.header, map[string]*string{
		"authorization": ptr("Bearer test-key"), "cookie": nil, "d3pay-session": ptr("s"), "user-agent": nil,
		"accept-encoding": nil, "x-d3-relay-service": ptr("markdown"), "x-d3-uri": ptr("/docs/a?q=1"),
		"x-d3-host": ptr("shop.example"), "x-d3-real-ip": ptr("192.0.2.1"),
	})
}

func TestCarriesTheVisitorsCookiesOnlyWithBothLocksOpen(t *testing.T) {
	for name, each := range map[string]struct {
		allowed *bool
		want    *string
	}{"allowed": {ptr(true), ptr("session=1")}, "not allowed": {nil, nil}} {
		t.Run(name, func(t *testing.T) {
			site, _ := newRelaySite(t, Handler{RelayCarry: each.allowed}, answered(relayRule(`,"carry":"all"`)))
			relay := withRelay(t, site, servedMarkdown)
			site.get("https://shop.example/")
			r := newVisit(http.MethodGet, "https://shop.example/docs")
			r.Header.Set("Cookie", "session=1; __Host-d3pay=s")

			expectRelayed(t, site.serve(r))
			expectHeaders(t, relay.recorded()[0].header, map[string]*string{"cookie": each.want})
		})
	}
}

func TestNeverRelaysAWellKnownPath(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, answered(`{"action":"pass","profile":{"id":"p1","rules":[
		{"id":"r","then":"relay","to":"a","match":{"path":{"op":"contains","value":"txt"}}},
		{"id":"w","then":"relay","to":"a","match":{"path":{"op":"prefix","value":"/.well-known"}}}]}}`))
	relay := withRelay(t, site, servedMarkdown)
	site.get("https://shop.example/")

	for _, path := range []string{"/robots.txt", "/.well-known/security.txt", "/.well-known/acme-challenge/a"} {
		expectEdge(t, site.get("https://shop.example"+path), http.StatusOK, modePass)
	}
	if len(relay.recorded()) != 0 {
		t.Fatal("an exempt path was relayed")
	}
}

func TestPausesAHostsRelayRulesForAMinuteAfterOneFails(t *testing.T) {
	site, endpoint := newRelaySite(t, Handler{}, answered(relayRule("")), answered(passAnswer))
	relay := withRelay(t, site, refusedRelay)
	site.get("https://shop.example/")

	response := site.get("https://shop.example/docs")

	expectEdge(t, response, http.StatusOK, modeFailOpen)
	if response.Body.String() != "origin page" {
		t.Fatalf("body %q", response.Body.String())
	}
	relay.answer = servedMarkdown
	expectEdge(t, site.get("https://shop.example/docs"), http.StatusOK, modePass)
	if len(relay.recorded()) != 1 || len(endpoint.recorded()) != 2 {
		t.Fatalf("%d relays, %d calls", len(relay.recorded()), len(endpoint.recorded()))
	}
	if endpoint.recorded()[1].payload["profileId"] != "p1" {
		t.Fatal("the pause dropped the profile")
	}
	site.clock.advance(relayPause - time.Second)
	expectEdge(t, site.get("https://shop.example/docs"), http.StatusOK, modePass)
	site.clock.advance(time.Second)
	expectRelayed(t, site.get("https://shop.example/docs"))
}

func TestHoldsNoMoreRelayPausesThanHosts(t *testing.T) {
	store := newProfileStore(2)
	start := time.Unix(1000, 0)
	for i := range 4 {
		store.pauseRelays("h"+strconv.Itoa(i)+".example", start.Add(time.Duration(i)*time.Second))
	}
	if len(store.relaysPausedUntil) != 2 || !store.relaysPaused("H3.example:443", start) || store.relaysPaused("h0.example", start) {
		t.Fatalf("paused %v", store.relaysPausedUntil)
	}
}

func TestAnswers502ForAFailedRelayThatMayNotFallBack(t *testing.T) {
	for name, each := range map[string]struct{ more, method string }{
		"onFail error":        {`,"onFail":"error"`, http.MethodGet},
		"a body already sent": {"", http.MethodPost},
	} {
		t.Run(name, func(t *testing.T) {
			site, _ := newRelaySite(t, Handler{}, answered(relayRule(each.more)))
			withRelay(t, site, refusedRelay)
			site.get("https://shop.example/")

			response := site.serve(httptest.NewRequest(each.method, "https://shop.example/docs", strings.NewReader("b")))

			expectEdge(t, response, http.StatusBadGateway, modeFailClosed)
			expectJSON(t, response, `{"error":"relay_unavailable"}`)
			if len(site.reached) != 1 {
				t.Fatal("the origin was reached")
			}
		})
	}
}

const relayPlan = `{"request":[{"do":"relay","to":"markdown"}],"response":[{"do":"header.set","name":"x-a","value":"1"}]}`

func TestRelaysWhereAPlanEndsInARelay(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, passWithPlan(relayPlan))
	relay := withRelay(t, site, servedMarkdown)

	response := site.serve(post("https://shop.example/a?d3pay_handoff=x", "whole body"))

	expectRelayed(t, response)
	expectReceipt(t, response.Header())
	if response.Header().Get("X-A") != "" || len(site.reached) != 0 {
		t.Fatal("a relayed request ran the origin's steps or reached it")
	}
	call := relay.recorded()[0]
	if call.body != "whole body" || call.header.Get("X-D3-Uri") != "/a?d3pay_handoff=x" {
		t.Fatalf("relay got %+v", call)
	}
}

func TestServesTheOriginWithTheStepsAndReceiptWhenAPlansRelayFails(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, passWithPlan(relayPlan))
	withRelay(t, site, refusedRelay)

	response := site.get("https://shop.example/a?keep=1&d3pay_handoff=x")

	expectEdge(t, response, http.StatusOK, modeFailOpen)
	expectReceipt(t, response.Header())
	if query := site.onlyOriginRequest().URL.RawQuery; response.Header().Get("X-A") != "1" || query != "keep=1" {
		t.Fatalf("headers %v, origin query %q", response.Header(), query)
	}

	failed := site.serve(post("https://shop.example/a", "b"))
	expectEdge(t, failed, http.StatusBadGateway, modeFailClosed)
	expectReceipt(t, failed.Header())
}

func TestSendsNothingToDNAWhenTheSiteSwitchesRelayOff(t *testing.T) {
	t.Run("a relay rule takes the call", func(t *testing.T) {
		site, endpoint := newRelaySite(t, Handler{Relay: ptr(false)}, answered(relayRule("")))
		site.get("https://shop.example/")
		expectEdge(t, site.get("https://shop.example/docs"), http.StatusOK, modePass)
		if len(endpoint.recorded()) != 2 || site.handler.relay != nil {
			t.Fatal("no decision call")
		}
	})
	t.Run("a plan's request goes to the origin, with any method", func(t *testing.T) {
		site, _ := newRelaySite(t, Handler{Relay: ptr(false)}, passWithPlan(relayPlan))
		expectEdge(t, site.serve(post("https://shop.example/a", "b")), http.StatusOK, modePass)
		if site.bodies[0] != "b" {
			t.Fatalf("origin body %q", site.bodies[0])
		}
	})
	t.Run("onFail error answers 502", func(t *testing.T) {
		site, _ := newRelaySite(t, Handler{Relay: ptr(false)},
			passWithPlan(`{"request":[{"do":"relay","to":"a","onFail":"error"}]}`))
		response := site.get("https://shop.example/a")
		expectEdge(t, response, http.StatusBadGateway, modeFailClosed)
		expectReceipt(t, response.Header())
		expectJSON(t, response, `{"error":"relay_unavailable"}`)
	})
}

func TestGivesARelayedHostOneCallAMinuteAndRelaysWhenItFails(t *testing.T) {
	site, endpoint := newRelaySite(t, Handler{FailMode: "closed"},
		answered(relayRule("")), endpointAnswer{status: http.StatusServiceUnavailable})
	relay := withRelay(t, site, servedMarkdown)
	site.get("https://shop.example/")
	expectRelayed(t, site.get("https://shop.example/docs"))
	site.clock.advance(61 * time.Second)

	expectRelayed(t, site.serve(post("https://shop.example/docs", "whole body")))

	if len(endpoint.recorded()) != 2 || relay.recorded()[1].body != "whole body" {
		t.Fatalf("calls %d, relayed body %q", len(endpoint.recorded()), relay.recorded()[1].body)
	}
}

func TestFailsARelayPastItsBudget(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, answered(relayRule(`,"budgetMs":1000`)))
	withRelay(t, site, func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	site.get("https://shop.example/")

	start := time.Now()
	expectEdge(t, site.get("https://shop.example/docs"), http.StatusOK, modeFailOpen)
	if took := time.Since(start); took < time.Second || took > 5*time.Second {
		t.Fatalf("took %v", took)
	}
}

func TestFollowsNoRedirectOfTheRelay(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, answered(relayRule("")))
	relay := withRelay(t, site, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
	})
	site.get("https://shop.example/")

	expectEdge(t, site.get("https://shop.example/docs"), http.StatusOK, modeFailOpen)
	if len(relay.recorded()) != 1 {
		t.Fatal("the key followed a redirect")
	}
}

func TestStreamsARelayedAnswerPastItsBudgetAndCutsABrokenOneShort(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, answered(relayRule(`,"budgetMs":1000`)))
	next := make(chan bool)
	withRelay(t, site, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-D3-Relay", "served")
		_, _ = io.WriteString(w, "first\n")
		w.(http.Flusher).Flush()
		<-next
		_, _ = io.WriteString(w, "second\n")
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	})
	site.get("https://shop.example/")
	server := serveOverHTTP(t, site, site.origin)
	r, _ := http.NewRequest(http.MethodGet, server.URL+"/docs", nil)
	r.Host = "shop.example"
	response, err := (&http.Client{Timeout: 5 * time.Second}).Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	reader := bufio.NewReader(response.Body)

	if line, _ := reader.ReadString('\n'); line != "first\n" {
		t.Fatalf("got %q before DNA went on", line)
	}
	time.Sleep(1100 * time.Millisecond)
	close(next)
	if line, _ := reader.ReadString('\n'); line != "second\n" {
		t.Fatalf("got %q past the budget", line)
	}
	if _, err := reader.ReadByte(); err == nil || err == io.EOF {
		t.Fatalf("a broken answer ended as a whole one: %v", err)
	}
}

func TestSendsARelayedAnswersHeadersBeforeItsFirstByte(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, answered(relayRule("")))
	speak := make(chan struct{})
	defer close(speak)
	withRelay(t, site, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-D3-Relay", "served")
		w.Header().Set("Content-Type", "text/event-stream")
		w.(http.Flusher).Flush()
		<-speak
	})
	site.get("https://shop.example/")
	server := serveOverHTTP(t, site, site.origin)
	r, _ := http.NewRequest(http.MethodGet, server.URL+"/docs", nil)
	r.Host = "shop.example"

	response, err := (&http.Client{Timeout: 5 * time.Second}).Do(r)
	if err != nil {
		t.Fatalf("no headers while DNA is quiet: %v", err)
	}
	defer response.Body.Close()
	if got := response.Header.Get("Content-Type"); got != "text/event-stream" {
		t.Fatalf("content type %q", got)
	}
}

func TestRelaysNoHeaderConnectionNames(t *testing.T) {
	endpoint := newRelayEndpoint("https://edge.example/v1/decision", "key", exclusions{}, false)
	header := http.Header{"Connection": {"keep-alive, X-Hop"}, "X-Hop": {"1"}, "X-Kept": {"1"}}

	_, sent := lowercaseHeaders(endpoint.headersFor(relayedRequest{method: "GET", header: header}, relayTarget{to: "md"}))
	shown := http.Header{}
	servedHeaders(shown, header)

	if sent["x-hop"] != "" || sent["x-kept"] != "1" || shown.Get("X-Hop") != "" || shown.Get("X-Kept") != "1" {
		t.Fatalf("sent %v, shown %v", sent, shown)
	}
}

func TestAVisitorWhoBreaksOffPausesNoRelays(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, answered(relayRule("")))
	withRelay(t, site, servedMarkdown)
	site.get("https://shop.example/")
	done := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		_ = site.handler.ServeHTTP(w, r, nil)
	}))
	defer server.Close()
	client, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(client, "POST /docs HTTP/1.1\r\nHost: shop.example\r\nContent-Length: 100\r\n\r\npart")
	time.Sleep(50 * time.Millisecond)
	_ = client.Close()
	<-done

	if site.handler.profiles.relaysPaused("shop.example", site.clock.now()) {
		t.Fatal("one visitor paused every visitor's relays")
	}
}
