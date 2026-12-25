package dna

import (
	"encoding/json"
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

type blockBody struct {
	Blocked  bool   `json:"blocked"`
	RuleID   string `json:"ruleId,omitempty"`
	Tier     string `json:"tier,omitempty"`
	Identity string `json:"identity,omitempty"`
}

// writeBlock is the machine-readable 403. The rule id and verdict are tenant-authored, so they ride the body only.
func writeBlock(w http.ResponseWriter, body blockBody, mode string) {
	body.Blocked = true
	writeJSON(w, http.StatusForbidden, body, mode, false)
}

func blockBodyOf(d decision) blockBody {
	return blockBody{RuleID: d.ruleID, Tier: d.tier, Identity: d.identity}
}

// writePaymentUnavailable answers a paying request whose call failed: never the page, as the charge may have landed.
func writePaymentUnavailable(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadGateway, map[string]string{"error": "payment_unavailable"}, modeFailClosed, true)
}

func writeJSON(w http.ResponseWriter, status int, body any, mode string, noStore bool) {
	encoded, _ := json.Marshal(body)
	w.Header().Set("Content-Type", jsonContentType)
	if noStore {
		w.Header().Set("Cache-Control", "no-store")
	}
	w.Header().Set(edgeHeader, mode)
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
func receiptHeaders(instruction *paymentInstruction) func(http.Header) {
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

type taggedWriter struct {
	http.ResponseWriter
	mode     string
	decorate func(http.Header)
	tagged   bool
}

func newTaggedWriter(w http.ResponseWriter, mode string, decorate func(http.Header)) *taggedWriter {
	w.Header().Set(edgeHeader, mode)
	return &taggedWriter{ResponseWriter: w, mode: mode, decorate: decorate}
}

func (t *taggedWriter) WriteHeader(status int) {
	if status >= http.StatusOK {
		t.decorateOnce()
	}
	t.ResponseWriter.WriteHeader(status)
}

func (t *taggedWriter) decorateOnce() {
	if t.tagged {
		return
	}
	t.tagged = true
	t.Header().Set(edgeHeader, t.mode)
	if t.decorate != nil {
		t.decorate(t.Header())
	}
}

func (t *taggedWriter) Write(b []byte) (int, error) {
	if !t.tagged {
		t.WriteHeader(http.StatusOK)
	}
	return t.ResponseWriter.Write(b)
}

func (t *taggedWriter) Flush() {
	if !t.tagged {
		t.WriteHeader(http.StatusOK)
	}
	_ = http.NewResponseController(t.ResponseWriter).Flush()
}

func (t *taggedWriter) Unwrap() http.ResponseWriter { return t.ResponseWriter }
