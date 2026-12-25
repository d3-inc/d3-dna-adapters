package dna

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2"
)

const blockEnvProfile = `{"action":"pass","profile":{"id":"p1","ttlSeconds":300,"rules":[
	{"id":"env","then":"block","match":{"path":{"op":"exact","value":"/.env"}}}]}}`

func TestBlocksLocallyUnderAHeldProfile(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(blockEnvProfile))
	site := newTestSite(t, Handler{}, endpoint)
	site.get("https://shop.example/")

	response := site.get("https://shop.example/.env")

	expectEdge(t, response, http.StatusForbidden, modeLocalBlock)
	expectJSON(t, response, `{"blocked":true,"ruleId":"env"}`)
	if len(endpoint.recorded()) != 1 || len(site.reached) != 1 {
		t.Fatal("a local block took the call or reached the origin")
	}
}

func TestHoldsOneProfileForEverySpellingOfTheHost(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(blockEnvProfile))
	site := newTestSite(t, Handler{}, endpoint)
	site.get("https://shop.example/")
	for port := 1; port <= profileStoreMaxHosts+10; port++ {
		site.get("https://Shop.Example.:" + strconv.Itoa(port) + "/")
	}

	expectEdge(t, site.get("https://shop.example/.env"), http.StatusForbidden, modeLocalBlock)
}

func TestSendsTheHeldProfileID(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(blockEnvProfile))
	site := newTestSite(t, Handler{}, endpoint)

	site.get("https://shop.example/")
	site.get("https://shop.example/other")

	calls := endpoint.recorded()
	if _, sent := calls[0].payload["profileId"]; sent || calls[1].payload["profileId"] != "p1" {
		t.Fatalf("profile ids %v %v", calls[0].payload["profileId"], calls[1].payload["profileId"])
	}
}

func TestGivesABlockedHostOneCallAMinute(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(blockEnvProfile), answered(passAnswer))
	site := newTestSite(t, Handler{SampleRate: ptr(0.5)}, endpoint)
	site.draw = 0.1
	site.get("https://shop.example/")
	site.draw = 0.9

	expectEdge(t, site.get("https://shop.example/.env"), http.StatusForbidden, modeLocalBlock)
	site.clock.advance(61 * time.Second)
	expectEdge(t, site.get("https://shop.example/.env"), http.StatusOK, modePass)
	expectEdge(t, site.get("https://shop.example/.env"), http.StatusForbidden, modeLocalBlock)

	calls := endpoint.recorded()
	if len(calls) != 2 || calls[1].header.Get(sampleRateHeader) != "1" {
		t.Fatalf("calls %d, refresh rate %q", len(calls), calls[len(calls)-1].header.Get(sampleRateHeader))
	}
}

func TestAnswersTheLocalBlockWhenTheRefreshCallFails(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(blockEnvProfile), endpointAnswer{status: http.StatusServiceUnavailable})
	site := newTestSite(t, Handler{}, endpoint)
	site.get("https://shop.example/")
	site.clock.advance(61 * time.Second)

	response := site.get("https://shop.example/.env")

	expectEdge(t, response, http.StatusForbidden, modeLocalBlock)
	expectJSON(t, response, `{"blocked":true,"ruleId":"env"}`)
	if len(endpoint.recorded()) != 2 || len(site.reached) != 1 {
		t.Fatalf("calls %d, origin reached %d times", len(endpoint.recorded()), len(site.reached))
	}
}

func TestDropsTheProfileWhenItsLifeRunsOut(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(blockEnvProfile), answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)
	site.get("https://shop.example/")

	site.clock.advance(300 * time.Second)

	expectEdge(t, site.get("https://shop.example/.env"), http.StatusOK, modePass)
	if _, sent := endpoint.recorded()[1].payload["profileId"]; sent {
		t.Fatal("an expired profile was still held")
	}
}

func TestDropsTheHeldProfile(t *testing.T) {
	cases := map[string]string{
		"on a null one":         `{"action":"pass","profile":null}`,
		"on one it cannot read": `{"action":"pass","profile":{"id":"p2","rules":[{"id":"r","then":"later"}]}}`,
	}
	for name, replacement := range cases {
		t.Run(name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(blockEnvProfile), answered(replacement), answered(passAnswer))
			site := newTestSite(t, Handler{}, endpoint)
			site.get("https://shop.example/")
			site.get("https://shop.example/other")

			expectEdge(t, site.get("https://shop.example/.env"), http.StatusOK, modePass)
			if _, sent := endpoint.recorded()[2].payload["profileId"]; sent {
				t.Fatal("the dropped profile was still held")
			}
		})
	}
}

func TestIgnoresBlockRulesWhenTheSiteSwitchesThemOff(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(blockEnvProfile))
	site := newTestSite(t, Handler{LocalRules: ptr(false)}, endpoint)
	site.get("https://shop.example/")

	expectEdge(t, site.get("https://shop.example/.env"), http.StatusOK, modePass)
}

const sampleProfile = `{"action":"pass","profile":{"id":"p1","rules":[
	{"id":"priced","then":"sample","rate":1,"match":{"path":{"op":"prefix","value":"/premium"}}},
	{"id":"rest","then":"sample","rate":0.001,"match":{}}]}}`

func TestDrawsAtTheProfileRate(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(sampleProfile))
	site := newTestSite(t, Handler{SampleRate: ptr(0.5)}, endpoint)
	site.draw = 0.1
	site.get("https://shop.example/")
	site.draw = 0.9

	expectEdge(t, site.get("https://shop.example/premium/a"), http.StatusOK, modePass)
	expectEdge(t, site.get("https://shop.example/blog"), http.StatusOK, modeUnsampled)
	if got := endpoint.recorded()[1].header.Get(sampleRateHeader); got != "1" {
		t.Fatalf("rate %q", got)
	}
}

func TestCallsOnceAMinuteWhateverTheDrawSays(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(sampleProfile))
	site := newTestSite(t, Handler{}, endpoint)
	site.draw = 0.9
	site.get("https://shop.example/blog")

	site.clock.advance(59 * time.Second)
	expectEdge(t, site.get("https://shop.example/blog"), http.StatusOK, modeUnsampled)
	site.clock.advance(time.Second)
	expectEdge(t, site.get("https://shop.example/blog"), http.StatusOK, modePass)
	expectEdge(t, site.get("https://shop.example/blog"), http.StatusOK, modeUnsampled)

	calls := endpoint.recorded()
	if len(calls) != 2 {
		t.Fatalf("calls %d", len(calls))
	}
}

func TestCallsAsSoonAsTheProfileRunsOut(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(sampleProfile), answered(passAnswer))
	site := newTestSite(t, Handler{SampleRate: ptr(0.01)}, endpoint)
	site.draw = 0.9
	site.get("https://shop.example/premium/a")
	site.clock.advance(299 * time.Second)
	expectEdge(t, site.get("https://shop.example/premium/a"), http.StatusOK, modePass)

	site.clock.advance(time.Second)

	expectEdge(t, site.get("https://shop.example/premium/a"), http.StatusOK, modePass)
	expectEdge(t, site.get("https://shop.example/premium/a"), http.StatusOK, modeUnsampled)
}

func TestLetsASampledRequestThroughWhenItsMinuteCallFails(t *testing.T) {
	endpoint := newFakeEndpoint(t, endpointAnswer{status: http.StatusServiceUnavailable})
	site := newTestSite(t, Handler{SampleRate: ptr(0.5), FailMode: "closed"}, endpoint)
	site.draw = 0.1

	expectEdge(t, site.get("https://shop.example/"), http.StatusOK, modeFailOpen)
	expectEdge(t, site.get("https://shop.example/"), http.StatusForbidden, modeFailClosed)
}

func TestAnswersAPaying502WhenItsMinuteCallFails(t *testing.T) {
	endpoint := newFakeEndpoint(t, endpointAnswer{status: http.StatusServiceUnavailable})
	site := newTestSite(t, Handler{SampleRate: ptr(0.5)}, endpoint)
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/", nil)
	r.Header.Set("X-Payment", "p")

	expectEdge(t, site.serve(r), http.StatusBadGateway, modeFailClosed)
}

func TestGivesOneTurnAMinutePastTheHostLimit(t *testing.T) {
	store := newProfileStore(2)
	start := time.Unix(1000, 0)
	for _, round := range []struct {
		at   time.Duration
		want [3]bool
	}{
		{0, [3]bool{true, true, false}},
		{time.Second, [3]bool{false, false, false}},
		{time.Minute, [3]bool{true, true, false}},
	} {
		var got [3]bool
		for i, host := range []string{"a.example", "b.example", "c.example"} {
			got[i] = store.claimRefresh(host, start.Add(round.at))
		}
		if got != round.want {
			t.Fatalf("after %v: turns %v, want %v", round.at, got, round.want)
		}
	}
}

func TestFailsClosedOnARequestSamplingNeverSkips(t *testing.T) {
	endpoint := newFakeEndpoint(t, endpointAnswer{status: http.StatusServiceUnavailable})
	site := newTestSite(t, Handler{SampleRate: ptr(0.5), FailMode: "closed"}, endpoint)
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/", nil)
	r.Header.Set("Signature", "sig1=:a:")

	expectEdge(t, site.serve(r), http.StatusForbidden, modeFailClosed)
}

func TestDrawsAnUnreadablePathAtTheHighestRuleRate(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(sampleProfile), answered(passAnswer))
	site := newTestSite(t, Handler{SampleRate: ptr(0.5)}, endpoint)
	site.draw = 0.1
	site.get("https://shop.example/")
	site.draw = 0.9

	expectEdge(t, site.get("https://shop.example/premium/%61"), http.StatusOK, modePass)
	if got := endpoint.recorded()[1].header.Get(sampleRateHeader); got != "1" {
		t.Fatalf("rate %q", got)
	}
}

func TestReadsAProfileCredentialAsAPayment(t *testing.T) {
	endpoint := newFakeEndpoint(t,
		answered(`{"action":"pass","profile":{"id":"p1","rules":[],"credentials":[{"header":{"x-site-pay":{"op":"present"}}}]}}`),
		endpointAnswer{status: http.StatusServiceUnavailable})
	site := newTestSite(t, Handler{}, endpoint)
	site.get("https://shop.example/")

	r := httptest.NewRequest(http.MethodGet, "https://shop.example/paid", nil)
	r.Header.Set("X-Site-Pay", "1")

	expectEdge(t, site.serve(r), http.StatusBadGateway, modeFailClosed)
}

func TestTakesTheProfileBudgetUnlessTheSiteSetOne(t *testing.T) {
	slow := endpointAnswer{status: http.StatusOK, body: passAnswer, delay: 1500 * time.Millisecond}
	shortBudget := answered(`{"action":"pass","profile":{"id":"p1","rules":[],"budgets":{"decisionMs":1000}}}`)

	t.Run("the profile's", func(t *testing.T) {
		site := newTestSite(t, Handler{}, newFakeEndpoint(t, shortBudget, slow))
		site.get("https://shop.example/")
		expectEdge(t, site.get("https://shop.example/a"), http.StatusOK, modeFailOpen)
	})
	t.Run("the site's", func(t *testing.T) {
		site := newTestSite(t, Handler{Timeout: caddy.Duration(3 * time.Second)}, newFakeEndpoint(t, shortBudget, slow))
		site.get("https://shop.example/")
		expectEdge(t, site.get("https://shop.example/a"), http.StatusOK, modePass)
	})
}

func TestCallsOnceMoreWhenTheAnswerAsksAgain(t *testing.T) {
	endpoint := newFakeEndpoint(t,
		answered(`{"action":"pass","again":{"budgetMs":3000},"profile":`+sendBodyProfile+`}`),
		answered(`{"action":"block","ruleId":"tool"}`))
	site := newTestSite(t, Handler{}, endpoint)

	expectEdge(t, site.serve(apiPost("a=1")), http.StatusForbidden, modeBlock)

	calls := endpoint.recorded()
	if len(calls) != 2 || calls[0].payload["requestId"] != calls[1].payload["requestId"] {
		t.Fatalf("calls %d", len(calls))
	}
	if calls[1].payload["profileId"] != "p2" {
		t.Fatalf("second call %v", calls[1].payload)
	}
}

func TestTreatsASecondAgainAsAFailedCall(t *testing.T) {
	again := answered(`{"action":"pass","again":{}}`)
	endpoint := newFakeEndpoint(t, again, again)
	site := newTestSite(t, Handler{}, endpoint)

	expectEdge(t, site.get("https://shop.example/"), http.StatusOK, modeFailOpen)
	if len(endpoint.recorded()) != 2 {
		t.Fatalf("calls %d, want 2", len(endpoint.recorded()))
	}
}

func TestPaysFromTheProfileAnAgainCarried(t *testing.T) {
	endpoint := newFakeEndpoint(t,
		answered(`{"action":"pass","again":{},"profile":{"id":"p3","rules":[],
			"credentials":[{"header":{"x-site-pay":{"op":"present"}}}]}}`),
		endpointAnswer{status: http.StatusInternalServerError})
	site := newTestSite(t, Handler{}, endpoint)
	r := httptest.NewRequest(http.MethodGet, "https://shop.example/", nil)
	r.Header.Set("X-Site-Pay", "1")

	response := site.serve(r)

	expectEdge(t, response, http.StatusBadGateway, modeFailClosed)
	expectJSON(t, response, `{"error":"payment_unavailable"}`)
	if len(endpoint.recorded()) != 2 || len(site.reached) != 0 {
		t.Fatalf("calls %d, origin reached %d times", len(endpoint.recorded()), len(site.reached))
	}
}

func TestHonoursAgainOnlyOnAPassWithoutPayment(t *testing.T) {
	for name, answer := range map[string]string{
		"a block":      `{"action":"block","again":{}}`,
		"a payment":    `{"action":"pass","again":{},"payment":{"headers":{"x-r":"1"}}}`,
		"a null again": `{"action":"pass","again":null}`,
		"a true again": `{"action":"pass","again":true}`,
	} {
		t.Run(name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(answer))
			site := newTestSite(t, Handler{}, endpoint)
			site.get("https://shop.example/")
			endpoint.onlyCall()
		})
	}
}
