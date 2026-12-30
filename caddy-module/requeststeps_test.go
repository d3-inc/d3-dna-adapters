package dna

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

type requestStepVector struct {
	Name    string            `json:"name"`
	Steps   json.RawMessage   `json:"steps"`
	URI     string            `json:"uri"`
	Headers map[string]string `json:"headers"`
	After   struct {
		URI     string             `json:"uri"`
		Headers map[string]*string `json:"headers"`
	} `json:"after"`
	Outcomes []string `json:"outcomes"`
}

func requestStepVectors(t *testing.T) []requestStepVector {
	t.Helper()
	var file struct {
		Cases []requestStepVector `json:"cases"`
	}
	readVectors(t, "request-steps.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	return file.Cases
}

func TestRequestStepVectors(t *testing.T) {
	for _, vector := range requestStepVectors(t) {
		t.Run(vector.Name, func(t *testing.T) {
			r := newVisit(http.MethodGet, "https://shop.example"+vector.URI)
			for name, value := range vector.Headers {
				r.Header.Set(name, value)
			}
			steps := stepsOf(t, "request", vector.Steps)
			relayed := relayedRequest{header: r.Header.Clone(), requestURI: vector.URI}.afterSteps(steps)

			edited := applyRequestSteps(r, steps)

			if edited.URL.RequestURI() != vector.After.URI || relayed.requestURI != vector.After.URI {
				t.Errorf("origin URI %q, relayed URI %q, want %q", edited.URL.RequestURI(), relayed.requestURI, vector.After.URI)
			}
			expectHeaders(t, edited.Header, vector.After.Headers)
			expectHeaders(t, relayed.header, vector.After.Headers)
			for i, outcome := range vector.Outcomes {
				if (steps[i].do == stepUnread) != (outcome == "unsupported") {
					t.Errorf("step %d read as %q, want %s", i, steps[i].do, outcome)
				}
			}
		})
	}
}

func TestDropsAHeaderACGIOriginWouldReadAsTheOneAStepNames(t *testing.T) {
	r := newVisit(http.MethodGet, "https://shop.example/a")
	r.Header = http.Header{"X_dna_agent": {"forged"}, "X_dna-Role": {"forged"}, "X_dna_other": {"kept"}}

	applyRequestSteps(r, stepsOf(t, "request", json.RawMessage(
		`[{"do":"header.set","name":"x-dna-agent","value":"GPTBot"},{"do":"header.remove","name":"x-dna-role"}]`)))

	if len(r.Header) != 2 || r.Header.Get("X-Dna-Agent") != "GPTBot" || r.Header.Get("X_dna_other") != "kept" {
		t.Fatalf("headers %v", r.Header)
	}
}

const requestPlan = `[{"do":"header.set","name":"x-dna-agent","value":"GPTBot"},{"do":"cookie.remove","name":"tracking"},
	{"do":"query.remove","name":"utm"}`

func stepVisit() *http.Request {
	r := newVisit(http.MethodGet, "https://shop.example/a?keep=1&utm=2&d3pay_browser=x")
	r.Header.Set("X-Dna-Agent", "forged")
	r.Header.Add("Cookie", "site=1; tracking=2")
	r.Header.Add("Cookie", "__Host-d3person=p")
	return r
}

func TestEditsTheRequestOnceOurCredentialsAreOffIt(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(`{"request":`+requestPlan+`]}`)))
	r := stepVisit()
	originalURL := *r.URL
	r = r.WithContext(context.WithValue(r.Context(), caddyhttp.OriginalRequestCtxKey,
		http.Request{Method: r.Method, RequestURI: r.RequestURI, URL: &originalURL}))

	expectEdge(t, site.serve(r), http.StatusOK, modePass)

	reached := site.onlyOriginRequest()
	expectHeaders(t, reached.Header, map[string]*string{"x-dna-agent": ptr("GPTBot"), "cookie": ptr("site=1")})
	original := reached.Context().Value(caddyhttp.OriginalRequestCtxKey).(http.Request)
	if reached.RequestURI != "/a?keep=1" || original.RequestURI != "/a?keep=1" || original.URL.RawQuery != "keep=1" {
		t.Fatalf("origin URI %q, original %q", reached.RequestURI, original.RequestURI)
	}
}

func TestRelaysTheEditedRequestAndFallsBackToItWithoutOurCredentials(t *testing.T) {
	site, _ := newRelaySite(t, Handler{}, passWithPlan(`{"request":`+requestPlan+`,{"do":"relay","to":"markdown"}]}`))
	relay := withRelay(t, site, refusedRelay)

	expectEdge(t, site.serve(stepVisit()), http.StatusOK, modeFailOpen)

	expectHeaders(t, relay.recorded()[0].header, map[string]*string{
		"x-dna-agent": ptr("GPTBot"), "x-d3-uri": ptr("/a?keep=1&d3pay_browser=x"), "d3pay-person": ptr("p"), "cookie": nil,
	})
	reached := site.onlyOriginRequest()
	expectHeaders(t, reached.Header, map[string]*string{
		"x-dna-agent": ptr("GPTBot"), "cookie": ptr("site=1"), "d3pay-person": nil,
	})
	if reached.RequestURI != "/a?keep=1" {
		t.Fatalf("origin URI %q", reached.RequestURI)
	}
}

func TestRunsNoRequestStepWhereAnotherIsRequiredAndUnread(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(`{"request":`+requestPlan+
		`,{"do":"header.set","name":"authorization","value":"x","must":true}]}`)))

	expectEdge(t, site.serve(stepVisit()), http.StatusBadGateway, modeFailClosed)
	if len(site.reached) != 0 {
		t.Fatal("the origin was reached")
	}
}
