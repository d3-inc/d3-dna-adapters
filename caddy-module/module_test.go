package dna

import (
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/caddyconfig/caddyfile"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
)

func TestReadsTheCaddyfileDirective(t *testing.T) {
	d := caddyfile.NewTestDispenser(`dna key-1 {
		endpoint https://edge.example/v1/decision
		fail_mode closed
		timeout 2s
		payment_timeout 20s
		sample_rate 0.25
		exclude_headers x-a,x-b x-c
		exclude_cookies session
		local_rules false
		send_body false
		send_headers x-tenant,x-plan x-seat
		send_cookies tier
		relay false
		relay_carry true
	}`)
	var h Handler
	if err := h.UnmarshalCaddyfile(d); err != nil {
		t.Fatal(err)
	}
	if h.APIKey != "key-1" || *h.Endpoint != "https://edge.example/v1/decision" || h.FailMode != "closed" ||
		time.Duration(h.Timeout) != 2*time.Second || time.Duration(h.PaymentTimeout) != 20*time.Second ||
		*h.SampleRate != 0.25 || len(h.ExcludeHeaders) != 2 || *h.LocalRules || *h.SendBody ||
		len(h.SendHeaders) != 2 || len(h.SendCookies) != 1 || *h.Relay || !*h.RelayCarry {
		t.Fatalf("handler %+v", h)
	}
}

func TestRefusesAnUnknownOptionOrABadValue(t *testing.T) {
	for _, text := range []string{
		"dna {\n\tunknown 1\n}",
		"dna {\n\ttimeout soon\n}",
		"dna {\n\tenabled maybe\n}",
		"dna {\n\tfail_mode\n}",
		"dna {\n\tsend_body maybe\n}",
		"dna a b",
	} {
		var h Handler
		if err := h.UnmarshalCaddyfile(caddyfile.NewTestDispenser(text)); err == nil {
			t.Errorf("accepted %q", text)
		}
	}
}

func TestRefusesAConfigThatCannotRunSafely(t *testing.T) {
	for name, h := range map[string]Handler{
		"an unknown fail mode": {FailMode: "sometimes"},
		"a rate of zero":       {SampleRate: ptr(0.0)},
		"a rate above one":     {SampleRate: ptr(1.5)},
		"a negative timeout":   {Timeout: caddy.Duration(-time.Second)},
	} {
		if err := h.Validate(); err == nil {
			t.Errorf("accepted %s", name)
		}
	}
}

func TestSwitchesDNAOnOnlyWithAnEndpointOrKey(t *testing.T) {
	cases := map[string]struct {
		handler Handler
		want    string
	}{
		"nothing set":                {Handler{}, ""},
		"a key alone":                {Handler{APIKey: "k"}, defaultEndpoint},
		"an endpoint":                {Handler{Endpoint: ptr("https://e.example")}, "https://e.example"},
		"an empty endpoint":          {Handler{APIKey: "k", Endpoint: ptr("")}, ""},
		"enabled false":              {Handler{APIKey: "k", Enabled: ptr(false)}, ""},
		"a key from the environment": {Handler{APIKey: "{env.DNA_TEST_KEY}"}, defaultEndpoint},
	}
	t.Setenv("DNA_TEST_KEY", "from-env")
	for name, each := range cases {
		h := each.handler
		if err := h.setup(zap.NewNop(), caddy.NewReplacer()); err != nil {
			t.Fatal(err)
		}
		if h.client.endpoint != each.want || h.on != (each.want != "") {
			t.Errorf("%s: endpoint %q, on %v", name, h.client.endpoint, h.on)
		}
	}
}

func TestHoldsTheSiteRateToOneInAWholeNumber(t *testing.T) {
	for configured, want := range map[float64]float64{0.3: 1.0 / 3, 0.0001: 0.001, 1: 1, 0: 1, 2: 1} {
		if got := siteSampleRate(configured); got != want {
			t.Errorf("siteSampleRate(%v) = %v, want %v", configured, got, want)
		}
	}
}

func TestWarnsWhenTheKeyReadsAsEmptyAndLeavesDNAOff(t *testing.T) {
	const unsetKey = "{env.DNA_TEST_UNSET_KEY}"
	cases := map[string]struct {
		handler Handler
		want    int
	}{
		"a key from an unset variable": {Handler{APIKey: unsetKey}, 1},
		"no key":                       {Handler{}, 0},
		"a key that reads":             {Handler{APIKey: "k"}, 0},
		"switched off":                 {Handler{APIKey: unsetKey, Enabled: ptr(false)}, 0},
		"an empty endpoint":            {Handler{APIKey: unsetKey, Endpoint: ptr("")}, 0},
	}
	for name, each := range cases {
		core, logs := observer.New(zap.WarnLevel)
		h := each.handler
		if err := h.setup(zap.New(core), caddy.NewReplacer()); err != nil {
			t.Fatal(err)
		}
		if got := logs.FilterMessageSnippet("dna is off").Len(); got != each.want {
			t.Errorf("%s: %d warnings, want %d", name, got, each.want)
		}
	}
}
