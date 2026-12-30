// Package dna is a DNA adapter as a Caddy handler: it asks the decision endpoint about each request, then passes it
// to the next handler or answers for it, as PROTOCOL.md specifies.
package dna

import (
	"fmt"
	"math/rand/v2"
	"net/http"
	"strconv"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/caddyconfig/caddyfile"
	"github.com/caddyserver/caddy/v2/caddyconfig/httpcaddyfile"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
	"go.uber.org/zap"
)

const (
	// One literal, which scripts/recipe-names.ts reads; a copy that changes what it does sends a type of its own.
	adapterName            = "caddy-module:0.5.0"
	defaultEndpoint        = "https://edge-api.d3.com/v1/decision"
	defaultDecisionTimeout = 5 * time.Second
	defaultPayingTimeout   = 15 * time.Second
)

func init() {
	caddy.RegisterModule(Handler{})
	httpcaddyfile.RegisterHandlerDirective("dna", parseCaddyfile)
	httpcaddyfile.RegisterDirectiveOrder("dna", httpcaddyfile.Before, "redir")
}

// Handler is the `dna` directive. Every field is optional: with no key and no endpoint DNA is off, and the handler
// only keeps our names off the request the site receives.
type Handler struct {
	APIKey         string         `json:"api_key,omitempty"`
	Endpoint       *string        `json:"endpoint,omitempty"`
	Enabled        *bool          `json:"enabled,omitempty"`
	FailMode       string         `json:"fail_mode,omitempty"`
	Timeout        caddy.Duration `json:"timeout,omitempty"`
	PaymentTimeout caddy.Duration `json:"payment_timeout,omitempty"`
	SampleRate     *float64       `json:"sample_rate,omitempty"`
	ExcludeHeaders []string       `json:"exclude_headers,omitempty"`
	ExcludeCookies []string       `json:"exclude_cookies,omitempty"`
	LocalRules     *bool          `json:"local_rules,omitempty"`
	SendBody       *bool          `json:"send_body,omitempty"`
	SendHeaders    []string       `json:"send_headers,omitempty"`
	SendCookies    []string       `json:"send_cookies,omitempty"`
	Relay          *bool          `json:"relay,omitempty"`
	RelayCarry     *bool          `json:"relay_carry,omitempty"`

	on         bool
	client     decisionClient
	failClosed bool
	budgets    siteBudgets
	sampleRate float64
	switches   localRuleSwitches
	sendBody   bool
	sendValues namesLists
	bodyWait   time.Duration
	exclude    exclusions
	profiles   *profileStore
	relay      *relayEndpoint
	logger     *zap.Logger
	now        func() time.Time
	random     func() float64
}

func (Handler) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "http.handlers.dna",
		New: func() caddy.Module { return new(Handler) },
	}
}

func (h *Handler) Provision(ctx caddy.Context) error {
	return h.setup(ctx.Logger(), caddy.NewReplacer())
}

func (h *Handler) setup(logger *zap.Logger, replacer *caddy.Replacer) error {
	h.logger = logger
	h.now = time.Now
	h.random = rand.Float64
	h.bodyWait = defaultBodyWait
	h.profiles = newProfileStore(profileStoreMaxHosts)

	apiKey := replacer.ReplaceAll(h.APIKey, "")
	endpoint := h.endpointOf(apiKey, replacer)
	h.on = endpoint != ""
	h.client = decisionClient{http: newDecisionHTTPClient(), endpoint: endpoint, apiKey: apiKey, adapterName: adapterName}
	h.failClosed = h.FailMode == "closed"
	h.budgets = siteBudgets{
		decisionBudgets: decisionBudgets{
			decision: durationOr(h.Timeout, defaultDecisionTimeout),
			paying:   durationOr(h.PaymentTimeout, defaultPayingTimeout),
		},
		decisionChosen: h.Timeout > 0,
		payingChosen:   h.PaymentTimeout > 0,
	}
	h.sampleRate = 1
	if h.SampleRate != nil {
		h.sampleRate = siteSampleRate(*h.SampleRate)
	}
	h.switches = localRuleSwitches{blocks: h.LocalRules == nil || *h.LocalRules}
	if h.SampleRate != nil {
		h.switches.siteSampleRate = h.sampleRate
	}
	h.sendBody = h.SendBody == nil || *h.SendBody
	h.exclude = exclusions{
		headers: parseNameList(h.ExcludeHeaders, true),
		cookies: parseNameList(h.ExcludeCookies, false),
	}
	h.sendValues = namesLists{
		Headers: parseNameList(h.SendHeaders, true),
		Cookies: parseNameList(h.SendCookies, false),
	}

	if h.Relay == nil || *h.Relay {
		h.relay = newRelayEndpoint(endpoint, apiKey, h.exclude, h.RelayCarry != nil && *h.RelayCarry)
	}

	if warning := exclusionOverflowWarning(h.exclude); warning != "" {
		h.logger.Warn(warning)
	}
	if h.keyResolvesToNothing(apiKey) {
		h.logger.Warn("dna is off: its api_key is set but reads as empty, as from an unset environment variable")
	}
	if h.on && apiKey == "" {
		h.logger.Warn("dna has an endpoint but no api_key: every call will be refused and the site fails open")
	}
	return nil
}

func (h *Handler) keyResolvesToNothing(apiKey string) bool {
	return h.APIKey != "" && apiKey == "" && h.Endpoint == nil && (h.Enabled == nil || *h.Enabled)
}

func (h *Handler) endpointOf(apiKey string, replacer *caddy.Replacer) string {
	if h.Enabled != nil && !*h.Enabled {
		return ""
	}
	if h.Endpoint != nil {
		return replacer.ReplaceAll(*h.Endpoint, "")
	}
	if apiKey != "" {
		return defaultEndpoint
	}
	return ""
}

// newDecisionHTTPClient follows no redirect: a decision answered from elsewhere is a failed call, and the key
// stays with the endpoint it was configured for.
func newDecisionHTTPClient() *http.Client {
	return &http.Client{
		Transport: http.DefaultTransport.(*http.Transport).Clone(),
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func durationOr(configured caddy.Duration, fallback time.Duration) time.Duration {
	if configured > 0 {
		return time.Duration(configured)
	}
	return fallback
}

func (h *Handler) Validate() error {
	if h.FailMode != "" && h.FailMode != "open" && h.FailMode != "closed" {
		return fmt.Errorf("dna: fail_mode must be open or closed, not %q", h.FailMode)
	}
	if h.Timeout < 0 || h.PaymentTimeout < 0 {
		return fmt.Errorf("dna: a timeout cannot be negative")
	}
	if h.SampleRate != nil && !(*h.SampleRate > 0 && *h.SampleRate <= 1) {
		return fmt.Errorf("dna: sample_rate must be above 0 and at most 1, not %v", *h.SampleRate)
	}
	return nil
}

func parseCaddyfile(helper httpcaddyfile.Helper) (caddyhttp.MiddlewareHandler, error) {
	h := new(Handler)
	err := h.UnmarshalCaddyfile(helper.Dispenser)
	return h, err
}

// UnmarshalCaddyfile reads:
//
//	dna [<api_key>] {
//		api_key         <key>
//		endpoint        <url>
//		enabled         <bool>
//		fail_mode       open|closed
//		timeout         <duration>
//		payment_timeout <duration>
//		sample_rate     <rate>
//		exclude_headers <names...>
//		exclude_cookies <names...>
//		local_rules     <bool>
//		send_body       <bool>
//		send_headers    <names...>
//		send_cookies    <names...>
//		relay           <bool>
//		relay_carry     <bool>
//	}
func (h *Handler) UnmarshalCaddyfile(d *caddyfile.Dispenser) error {
	d.Next()
	if d.NextArg() {
		h.APIKey = d.Val()
	}
	if d.NextArg() {
		return d.ArgErr()
	}
	for d.NextBlock(0) {
		if err := h.unmarshalSubdirective(d); err != nil {
			return err
		}
	}
	return nil
}

func (h *Handler) unmarshalSubdirective(d *caddyfile.Dispenser) error {
	switch name := d.Val(); name {
	case "exclude_headers":
		h.ExcludeHeaders = append(h.ExcludeHeaders, d.RemainingArgs()...)
		return nil
	case "exclude_cookies":
		h.ExcludeCookies = append(h.ExcludeCookies, d.RemainingArgs()...)
		return nil
	case "send_headers":
		h.SendHeaders = append(h.SendHeaders, d.RemainingArgs()...)
		return nil
	case "send_cookies":
		h.SendCookies = append(h.SendCookies, d.RemainingArgs()...)
		return nil
	case "api_key", "endpoint", "enabled", "fail_mode", "timeout", "payment_timeout", "sample_rate", "local_rules",
		"send_body", "relay", "relay_carry":
		var value string
		if !d.AllArgs(&value) {
			return d.ArgErr()
		}
		return h.setSubdirective(d, name, value)
	default:
		return d.Errf("unrecognized dna option %q", name)
	}
}

func (h *Handler) setSubdirective(d *caddyfile.Dispenser, name, value string) error {
	var err error
	switch name {
	case "api_key":
		h.APIKey = value
	case "endpoint":
		h.Endpoint = &value
	case "fail_mode":
		h.FailMode = value
	case "enabled":
		h.Enabled, err = parseBool(value)
	case "local_rules":
		h.LocalRules, err = parseBool(value)
	case "send_body":
		h.SendBody, err = parseBool(value)
	case "relay":
		h.Relay, err = parseBool(value)
	case "relay_carry":
		h.RelayCarry, err = parseBool(value)
	case "timeout":
		h.Timeout, err = parseDuration(value)
	case "payment_timeout":
		h.PaymentTimeout, err = parseDuration(value)
	case "sample_rate":
		var rate float64
		rate, err = strconv.ParseFloat(value, 64)
		h.SampleRate = &rate
	}
	if err != nil {
		return d.Errf("dna %s: %v", name, err)
	}
	return nil
}

func parseBool(value string) (*bool, error) {
	parsed, err := strconv.ParseBool(value)
	return &parsed, err
}

func parseDuration(value string) (caddy.Duration, error) {
	parsed, err := caddy.ParseDuration(value)
	return caddy.Duration(parsed), err
}

var (
	_ caddy.Provisioner           = (*Handler)(nil)
	_ caddy.Validator             = (*Handler)(nil)
	_ caddyhttp.MiddlewareHandler = (*Handler)(nil)
	_ caddyfile.Unmarshaler       = (*Handler)(nil)
)
