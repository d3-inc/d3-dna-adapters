package dna

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"regexp"
	"strings"
)

const (
	edgeHeader      = "x-d3-edge"
	jsonContentType = "application/json; charset=utf-8"
	maxSetCookies   = 2
)

const (
	modePass            = "pass"
	modeBlock           = "block"
	modeLocalBlock      = "local-block"
	modeFailOpen        = "fail-open"
	modeFailClosed      = "fail-closed"
	modeDisabled        = "disabled"
	modeUnsampled       = "unsampled"
	modeRelay           = "relay"
	modePaymentRequired = "payment-required"
	modePaymentRedirect = "payment-redirect"
	modePaymentStub     = "payment-stub"
)

const headerSafeValueMaxLength = 8192

var headerSafeName = regexp.MustCompile("^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$")

// The server frames the answer itself: a framing header from an instruction could only break it.
var framingHeaders = []string{"content-length", "transfer-encoding", "connection", "keep-alive", "upgrade", "te", "trailer"}

// Appended rather than set: replacing the origin's would log a visitor out of the site, or revoke a browser's
// access to headers the site deliberately exposed.
var mergedHeaders = []string{"set-cookie", "access-control-expose-headers"}

// headerEdit changes an answer's headers just before they are sent. Nil changes nothing.
type headerEdit func(http.Header)

type blockBody struct {
	Blocked  bool   `json:"blocked"`
	RuleID   string `json:"ruleId,omitempty"`
	Tier     string `json:"tier,omitempty"`
	Identity string `json:"identity,omitempty"`
}

// writeBlock is the machine-readable 403. The rule id and verdict are tenant-authored, so they ride the body only.
func writeBlock(w http.ResponseWriter, body blockBody, mode string, receipt headerEdit) {
	body.Blocked = true
	writeJSON(w, http.StatusForbidden, body, mode, receipt)
}

func blockBodyOf(d decision) blockBody {
	return blockBody{RuleID: d.ruleID, Tier: d.tier, Identity: d.identity}
}

const (
	// errorPaymentUnavailable answers a paying request whose call failed: never the page, as the charge may have landed.
	errorPaymentUnavailable = "payment_unavailable"
	errorStepUnavailable    = "step_unavailable"
	errorRelayUnavailable   = "relay_unavailable"
)

// writeUnavailable carries the receipt, as the agent may have paid and the receipt is its proof.
func writeUnavailable(w http.ResponseWriter, reason string, receipt headerEdit) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusBadGateway, map[string]string{"error": reason}, modeFailClosed, receipt)
}

func writeJSON(w http.ResponseWriter, status int, body any, mode string, receipt headerEdit) {
	encoded, _ := json.Marshal(body)
	w.Header().Set("Content-Type", jsonContentType)
	w.Header().Set(edgeHeader, mode)
	if receipt != nil {
		receipt(w.Header())
	}
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

func paymentEdgeMode(status int) string {
	switch {
	case status == http.StatusPaymentRequired:
		return modePaymentRequired
	case isRedirect(status):
		return modePaymentRedirect
	case status == http.StatusOK:
		return modePaymentStub
	}
	return modeFailClosed
}

func isRedirect(status int) bool { return status >= 300 && status <= 399 }

func answerStatus(instruction *paymentInstruction) int {
	if instruction.status < 200 || instruction.status > 599 {
		return http.StatusBadGateway
	}
	return instruction.status
}

// writePaymentAnswer sends the instruction verbatim, plus no-store and our tag. A redirect carries no body and no
// content type: a JSON type on it misleads the client that follows it.
func writePaymentAnswer(w http.ResponseWriter, instruction *paymentInstruction) {
	status := answerStatus(instruction)
	header := w.Header()
	if !isRedirect(status) {
		header.Set("Content-Type", jsonContentType)
	}
	header.Set("Cache-Control", "no-store")
	for name, value := range headerSafeAnswerHeaders(instruction.headers) {
		header.Set(name, value)
	}
	header.Set(edgeHeader, paymentEdgeMode(status))
	for _, cookie := range headerSafeSetCookies(instruction.setCookies) {
		header.Add("Set-Cookie", cookie)
	}
	w.WriteHeader(status)
	if !isRedirect(status) && instruction.body != "" {
		_, _ = w.Write([]byte(instruction.body))
	}
}

// headerSafeAnswerHeaders re-checks every name and value before a header table: these are provider and tenant
// authored, and this adapter is the last place before the wire. One that fails is dropped, never escaped.
func headerSafeAnswerHeaders(headers map[string]string) map[string]string {
	safe := map[string]string{}
	for name, value := range headers {
		if headerSafeName.MatchString(name) && isHeaderSafeValue(value) &&
			!contains(framingHeaders, strings.ToLower(name)) {
			safe[name] = value
		}
	}
	return safe
}

func isHeaderSafeValue(value string) bool {
	return len(value) <= headerSafeValueMaxLength && printableASCII.MatchString(value)
}

func headerSafeSetCookies(cookies []string) []string {
	var safe []string
	for _, cookie := range cookies {
		if isHeaderSafeValue(cookie) && len(safe) < maxSetCookies {
			safe = append(safe, cookie)
		}
	}
	return safe
}

// receiptHeaders puts a settled payment's headers on the origin's response, and narrows its caching: the receipt
// carries the payer's balance and a redemption's Set-Cookie a session, which no shared cache may hold.
func receiptHeaders(instruction *paymentInstruction) headerEdit {
	if instruction == nil {
		return nil
	}
	safe := headerSafeAnswerHeaders(instruction.headers)
	cookies := headerSafeSetCookies(instruction.setCookies)
	if len(safe) == 0 && len(cookies) == 0 {
		return nil
	}
	return func(header http.Header) {
		for name, value := range safe {
			if contains(mergedHeaders, strings.ToLower(name)) && header.Get(name) != "" {
				header.Add(name, value)
			} else {
				header.Set(name, value)
			}
		}
		for _, cookie := range cookies {
			header.Add("Set-Cookie", cookie)
		}
		header.Set("Cache-Control", privateCacheControl(header.Values("Cache-Control")))
	}
}

// privateCacheControl keeps a shared cache out: only a bare `private` or `no-store` does, and `public` turns private.
func privateCacheControl(origin []string) string {
	var directives []string
	for _, part := range strings.Split(strings.Join(origin, ","), ",") {
		if part = strings.TrimSpace(part); part != "" {
			directives = append(directives, part)
		}
	}
	if len(directives) == 0 {
		return "private"
	}
	shared := -1
	for i, directive := range directives {
		switch strings.ToLower(directive) {
		case "private", "no-store":
			return strings.Join(directives, ", ")
		case "public":
			if shared == -1 {
				shared = i
			}
		}
	}
	if shared == -1 {
		return strings.Join(append([]string{"private"}, directives...), ", ")
	}
	directives[shared] = "private"
	return strings.Join(directives, ", ")
}

// taggedWriter runs the plan's response steps on the origin's answer, then adds the receipt and our tag, once, when its
// status is known. A page edit runs as the page streams.
type taggedWriter struct {
	http.ResponseWriter
	pass         originPass
	method       string
	siteOrigin   string
	page         *htmlScanner
	beforeOrigin http.Header
	stopOrigin   context.CancelFunc
	tagged       bool
	switched     bool
	refused      bool
}

func newTaggedWriter(w http.ResponseWriter, r *http.Request, pass originPass) *taggedWriter {
	tagged := &taggedWriter{ResponseWriter: w, pass: pass, method: r.Method, siteOrigin: siteOriginOf(r)}
	if len(pass.steps) > 0 {
		tagged.beforeOrigin = w.Header().Clone()
	}
	w.Header().Set(edgeHeader, pass.mode)
	return tagged
}

func (t *taggedWriter) WriteHeader(status int) {
	switch {
	case status == http.StatusSwitchingProtocols:
		t.switched = true
	case status >= http.StatusOK:
		t.decorateOnce(answerOf(status, t.method, t.Header()))
	}
	if !t.refused {
		t.ResponseWriter.WriteHeader(status)
	}
}

func (t *taggedWriter) decorateOnce(answer originAnswer) {
	if t.tagged {
		return
	}
	t.tagged = true
	outcomes, inserts := runResponseSteps(t.Header(), answer, t.pass.steps, t.siteOrigin)
	if requiredStepFailed(t.pass.steps, outcomes) {
		t.refuse()
		return
	}
	if len(inserts) > 0 {
		t.page = newHTMLScanner(inserts)
	}
	t.Header().Set(edgeHeader, t.pass.mode)
	if t.pass.receipt != nil {
		t.pass.receipt(t.Header())
	}
}

// refuse answers in the origin's place, with none of its headers, and drops the rest of what it writes.
func (t *taggedWriter) refuse() {
	t.refused = true
	clear(t.Header())
	maps.Copy(t.Header(), t.beforeOrigin)
	writeUnavailable(t.ResponseWriter, errorStepUnavailable, t.pass.receipt)
	_ = http.NewResponseController(t.ResponseWriter).Flush()
	t.stopOrigin()
}

// endRefusedAnswer ends the 502 cleanly where Caddy's proxy, stopped by a refusal, panics to cut the answer short.
func (t *taggedWriter) endRefusedAnswer() {
	if !t.refused {
		return
	}
	if cause := recover(); cause != nil && cause != http.ErrAbortHandler {
		panic(cause)
	}
}

// finish decorates an answer the origin did not write: Caddy writes its error page, or its empty 200, to the writer
// below this one.
func (t *taggedWriter) finish(err error) error {
	if !t.switched {
		t.decorateOnce(answerWithoutPage(err, t.Header()))
	}
	if t.refused {
		return nil
	}
	if t.page != nil {
		if held := t.page.rest(); len(held) > 0 {
			_, writeErr := t.ResponseWriter.Write(held)
			return errors.Join(err, writeErr)
		}
	}
	return err
}

func (t *taggedWriter) Write(b []byte) (int, error) {
	if !t.tagged {
		t.WriteHeader(http.StatusOK)
	}
	if t.refused {
		return len(b), nil
	}
	if t.page == nil {
		return t.ResponseWriter.Write(b)
	}
	if edited := t.page.feed(b); len(edited) > 0 {
		if _, err := t.ResponseWriter.Write(edited); err != nil {
			return 0, err
		}
	}
	return len(b), nil
}

func (t *taggedWriter) Flush() {
	if !t.tagged {
		t.WriteHeader(http.StatusOK)
	}
	if !t.refused {
		_ = http.NewResponseController(t.ResponseWriter).Flush()
	}
}

func (t *taggedWriter) Unwrap() http.ResponseWriter { return t.ResponseWriter }
