package dna

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"go.uber.org/zap"
)

const (
	relayPath = "/v1/relay"
	// relayMarkHeader marks an answer DNA means the visitor to see; anything else is an error of the relay itself.
	relayMarkHeader = "x-d3-relay"
	relayMarkServed = "served"
	// mcpSessionHeader names a session of the MCP server the relay answers for, which is DNA's own.
	mcpSessionHeader = "mcp-session-id"
)

var errNotServed = errors.New("the answer is not marked as served")

// relayEndpoint is /v1/relay beside the decision URL. Nil when the site switched relay off or it cannot be secure.
type relayEndpoint struct {
	http         *http.Client
	url          string
	apiKey       string
	exclude      exclusions
	carryAllowed bool
}

func relayURLOf(decisionURL string) (string, bool) {
	parsed, err := url.Parse(decisionURL)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil {
		return "", false
	}
	return "https://" + parsed.Host + relayPath, true
}

func newRelayEndpoint(decisionURL, apiKey string, exclude exclusions, carryAllowed bool) *relayEndpoint {
	relayURL, ok := relayURLOf(decisionURL)
	if !ok || apiKey == "" {
		return nil
	}
	return &relayEndpoint{
		http: newRelayHTTPClient(), url: relayURL, apiKey: apiKey, exclude: exclude, carryAllowed: carryAllowed,
	}
}

// newRelayHTTPClient leaves an answer's encoding alone: the visitor asked for it, so the visitor decodes it.
func newRelayHTTPClient() *http.Client {
	client := newDecisionHTTPClient()
	client.Transport.(*http.Transport).DisableCompression = true
	return client
}

// relayedRequest is the request as the visitor sent it, before anything of ours is taken off for the origin.
type relayedRequest struct {
	method     string
	host       string
	requestURI string
	ip         string
	header     http.Header
}

// headersFor is every header the relay gets: the visitor's own without the site's credentials or anything claiming to
// be ours, then ours.
func (e *relayEndpoint) headersFor(visitor relayedRequest, target relayTarget) http.Header {
	carries := target.carry == relayCarriesAll && e.carryAllowed
	header := http.Header{}
	hops := connectionNames(visitor.header)
	for name, values := range visitor.header {
		if lowered := strings.ToLower(name); !contains(hops, lowered) && e.travels(lowered, carries) {
			header[http.CanonicalHeaderKey(name)] = append([]string(nil), values...)
		}
	}
	jar := cookieHeaderOf(visitor.header)
	if carries {
		e.carryCredentials(header, visitor.header, jar)
	}
	own := map[string]string{}
	forwardOwnCookie(own, jar, paySessionCookie, paySessionHeader)
	forwardOwnCookie(own, jar, personPassCookie, personPassHeader)
	for name, value := range own {
		header.Set(name, value)
	}

	header.Set("Authorization", "Bearer "+e.apiKey)
	header.Set("X-D3-Relay-Service", target.to)
	header.Set("X-D3-Method", visitor.method)
	header.Set("X-D3-Host", visitor.host)
	header.Set("X-D3-Uri", visitor.requestURI)
	if visitor.ip != "" {
		header.Set("X-D3-Real-Ip", visitor.ip)
	}
	return header
}

// connectionNames are the headers `Connection` says end at this hop.
func connectionNames(header http.Header) []string {
	var names []string
	for _, name := range strings.Split(strings.Join(header.Values("Connection"), ","), ",") {
		names = append(names, strings.ToLower(strings.TrimSpace(name)))
	}
	return names
}

func (e *relayEndpoint) travels(name string, carries bool) bool {
	switch {
	case contains(hopByHopHeaders, name) || contains(neverForwardedHeaders, name) || contains(e.exclude.headers, name):
		return false
	case strings.HasPrefix(name, "x-d3-") || strings.HasPrefix(name, "d3pay-"):
		return false
	}
	return carries || name == mcpSessionHeader || !isHeldHeader(name)
}

// carryCredentials sends the visitor's own login and cookies, but never our cookies or what the site keeps back. The
// relay's own Authorization is the adapter key, so the visitor's travels under a name only we set.
func (e *relayEndpoint) carryCredentials(header, visitor http.Header, jar string) {
	if login := visitor.Values("Authorization"); len(login) > 0 && !contains(e.exclude.headers, "authorization") {
		header.Set("X-D3-Carry-Authorization", strings.Join(login, ", "))
	}
	if contains(e.exclude.headers, "cookie") {
		return
	}
	cookies, left := cookieHeaderWithout(jar, func(name string) bool {
		return isNamespaceCookie(name) || contains(e.exclude.cookies, name)
	})
	if left {
		header.Set("Cookie", cookies)
	}
}

// send returns only an answer DNA marked as served. The budget bounds the wait for its headers; its body then streams.
func (e *relayEndpoint) send(ctx context.Context, visitor relayedRequest, target relayTarget, body io.Reader, length int64) (*http.Response, error) {
	ctx, cancel := context.WithCancel(ctx)
	timer := time.AfterFunc(target.budget, cancel)
	response, err := e.call(ctx, visitor, target, body, length)
	inTime := timer.Stop()
	if err == nil && !inTime {
		response.Body.Close()
		err = context.DeadlineExceeded
	}
	if err != nil {
		cancel()
		return nil, err
	}
	response.Body = closingBody{ReadCloser: response.Body, afterClose: cancel}
	return response, nil
}

func (e *relayEndpoint) call(ctx context.Context, visitor relayedRequest, target relayTarget, body io.Reader, length int64) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, visitor.method, e.url, body)
	if err != nil {
		return nil, err
	}
	request.ContentLength = length
	request.Header = e.headersFor(visitor, target)
	if len(request.Header.Values("User-Agent")) == 0 {
		// An empty one keeps Go from sending its own in the visitor's name.
		request.Header.Set("User-Agent", "")
	}
	response, err := e.http.Do(request)
	if err != nil {
		return nil, err
	}
	if !isServedByDNA(response) {
		response.Body.Close()
		return nil, errorStatus{status: response.StatusCode, reason: errNotServed.Error()}
	}
	return response, nil
}

type closingBody struct {
	io.ReadCloser
	afterClose func()
}

func (b closingBody) Close() error {
	defer b.afterClose()
	return b.ReadCloser.Close()
}

func isServedByDNA(response *http.Response) bool {
	return strings.Join(response.Header.Values(relayMarkHeader), ", ") == relayMarkServed
}

// servedHeaders are DNA's own but the framing ones and its marker, over any the server had set.
func servedHeaders(header, served http.Header) {
	hops := connectionNames(served)
	for name, values := range served {
		if lowered := strings.ToLower(name); !contains(hops, lowered) && !contains(hopByHopHeaders, lowered) && lowered != relayMarkHeader {
			header[name] = append([]string(nil), values...)
		}
	}
	header.Set(edgeHeader, modeRelay)
}

// mayServeOriginInstead holds for a method whose body was never sent, so the origin can still have the request whole.
func mayServeOriginInstead(method string, target relayTarget) bool {
	return target.onFail != relayFailsWithError && !sendsBody(method)
}

func sendsBody(method string) bool { return method != http.MethodGet && method != http.MethodHead }

// visitorBody tells a relay that failed from a visitor who stopped sending.
type visitorBody struct {
	io.Reader
	brokeOff atomic.Bool
}

func (b *visitorBody) Read(into []byte) (int, error) {
	n, err := b.Reader.Read(into)
	if err != nil && err != io.EOF {
		b.brokeOff.Store(true)
	}
	return n, err
}

// serveByRelay answers with DNA's answer in place of the origin's. False when the relay failed: nothing is written,
// and the host's relays pause, unless it was the visitor who went away.
func (h *Handler) serveByRelay(w http.ResponseWriter, r *http.Request, visitor relayedRequest, target relayTarget, receipt headerEdit) bool {
	var body io.Reader
	var length int64
	sent := &visitorBody{Reader: r.Body}
	if sendsBody(r.Method) && r.Body != nil && r.Body != http.NoBody && r.ContentLength != 0 {
		body, length = sent, r.ContentLength
		// The transport can still be reading the body when it has failed, and a handler may not leave it to.
		defer r.Body.Close()
		// Go's HTTP/1 server otherwise holds an early answer back until the whole body has arrived.
		_ = http.NewResponseController(w).EnableFullDuplex()
	}

	response, err := h.relay.send(r.Context(), visitor, target, body, length)
	if err != nil {
		if r.Context().Err() == nil && !sent.brokeOff.Load() {
			h.profiles.pauseRelays(visitor.host, h.now())
			h.logger.Warn("dna relay not served", zap.String("host", visitor.host), zap.String("to", target.to), zap.Error(err))
		}
		return false
	}
	defer response.Body.Close()

	servedHeaders(w.Header(), response.Header)
	if receipt != nil {
		receipt(w.Header())
	}
	w.WriteHeader(response.StatusCode)
	// An event stream may say nothing for a while, and the visitor waits for it to open.
	_ = http.NewResponseController(w).Flush()
	if err := streamTo(w, response.Body); err != nil {
		h.logger.Warn("dna relay answer broke off", zap.String("host", visitor.host), zap.Error(err))
		// Ending normally would pass a part of the answer off as the whole.
		panic(http.ErrAbortHandler)
	}
	return true
}

// streamTo flushes each part as it arrives, so an answer that DNA streams reaches the visitor as it is written.
func streamTo(w http.ResponseWriter, body io.Reader) error {
	control := http.NewResponseController(w)
	part := make([]byte, 32<<10)
	for {
		n, err := body.Read(part)
		if n > 0 {
			if _, writeErr := w.Write(part[:n]); writeErr != nil {
				return writeErr
			}
			_ = control.Flush()
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}
