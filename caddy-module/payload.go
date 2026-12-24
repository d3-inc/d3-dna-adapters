package dna

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

const (
	// adapterSet 2: forwards our person pass, appends our Set-Cookie, strips our URL parameters, and forwards every
	// header and cookie but the never-sent and the site's exclusions. 3 rewrites MCP bodies, which this build does not.
	adapterSet = 2
	// headerSet 2 says the hint and navigation families were forwarded, so their absence can speak.
	headerSet           = 2
	contentDigestHeader = "content-digest"
)

// requestTarget is the request as the agent addressed it, before any rewrite in front of this handler.
type requestTarget struct {
	requestURI  string
	escapedPath string
	rawQuery    string
}

func targetOf(r *http.Request) requestTarget {
	source := r
	if original, ok := r.Context().Value(caddyhttp.OriginalRequestCtxKey).(http.Request); ok && original.URL != nil {
		source = &original
	}
	requestURI := source.RequestURI
	if !strings.HasPrefix(requestURI, "/") {
		requestURI = source.URL.RequestURI()
	}
	return requestTarget{
		requestURI:  requestURI,
		escapedPath: source.URL.EscapedPath(),
		rawQuery:    source.URL.RawQuery,
	}
}

type decisionPayload struct {
	RequestID       string            `json:"requestId"`
	Again           bool              `json:"again,omitempty"`
	IP              string            `json:"ip,omitempty"`
	Method          string            `json:"method"`
	URL             string            `json:"url"`
	Host            string            `json:"host"`
	Timestamp       string            `json:"timestamp"`
	HeaderSet       int               `json:"headerSet"`
	AdapterSet      int               `json:"adapterSet"`
	Secure          bool              `json:"secure"`
	Headers         map[string]string `json:"headers"`
	Cookies         map[string]string `json:"cookies"`
	DroppedHeaders  []string          `json:"droppedHeaders,omitempty"`
	DroppedCookies  []string          `json:"droppedCookies,omitempty"`
	DroppedUnlisted *namesFlags       `json:"droppedUnlisted,omitempty"`
	Held            *namesLists       `json:"held,omitempty"`
	Excluded        *namesLists       `json:"excluded,omitempty"`
	ProfileID       string            `json:"profileId,omitempty"`
	Body            map[string]string `json:"body,omitempty"`
}

type payloadInput struct {
	request   *http.Request
	target    requestTarget
	host      string
	body      requestBody
	bodySent  map[string]string
	exclude   exclusions
	send      namesLists
	again     bool
	profile   *profile
	requestID string
	now       time.Time
}

func buildPayload(in payloadInput) decisionPayload {
	r := in.request
	sent := forwardAll(r.Header, in.exclude, in.send)
	jar := cookieHeaderOf(r.Header)
	forwardOwnCookie(sent.headers, jar, paySessionCookie, paySessionHeader)
	forwardOwnCookie(sent.headers, jar, personPassCookie, personPassHeader)
	applyContentDigest(&sent, in.body)
	excluded, unlisted := withheld(in.exclude, sent.unlisted)

	payload := decisionPayload{
		RequestID:       in.requestID,
		Again:           in.again,
		IP:              connectionIP(r),
		Method:          r.Method,
		URL:             in.target.requestURI,
		Host:            in.host,
		Timestamp:       in.now.UTC().Format("2006-01-02T15:04:05.000Z"),
		HeaderSet:       headerSet,
		AdapterSet:      adapterSet,
		Secure:          r.TLS != nil,
		Headers:         latin1Values(sent.headers),
		Cookies:         latin1Values(sent.cookies),
		DroppedHeaders:  sent.droppedHeaders,
		DroppedCookies:  sent.droppedCookies,
		DroppedUnlisted: unlisted,
		Held:            heldField(sent.held),
		Excluded:        excluded,
		Body:            in.bodySent,
	}
	if in.profile != nil {
		payload.ProfileID = in.profile.id
	}
	return payload
}

func forwardOwnCookie(headers map[string]string, jar, cookie, header string) {
	if value, ok := readCookie(jar, cookie); ok && value != "" && len(value) <= ownCredentialMaxLen {
		headers[header] = value
	}
}

// applyContentDigest replaces the client's claim with the digest of the bytes received. An empty body must not
// smuggle a forged claim through, a body-less request without a claim gets none, and a body not held whole
// loses the claim, named so the endpoint does not blame the agent for a limit of ours.
func applyContentDigest(sent *forwarded, body requestBody) {
	_, claimed := sent.headers[contentDigestHeader]
	switch {
	case body.omitted != "":
		if claimed {
			delete(sent.headers, contentDigestHeader)
			sent.nameDroppedHeader(contentDigestHeader)
		}
	case len(body.bytes) > 0 || claimed:
		sent.headers[contentDigestHeader] = sha256ContentDigest(body.bytes)
	}
}

func sha256ContentDigest(body []byte) string {
	sum := sha256.Sum256(body)
	return "sha-256=:" + base64.StdEncoding.EncodeToString(sum[:]) + ":"
}

// connectionIP is the client Caddy resolved: the peer, or a forwarded address only from a proxy in trusted_proxies.
func connectionIP(r *http.Request) string {
	if resolved, ok := caddyhttp.GetVar(r.Context(), caddyhttp.ClientIPVarKey).(string); ok && resolved != "" {
		return resolved
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// latin1Values reads each header byte as one character, as a fetch Headers object does, so a value holding a byte
// past ASCII reaches the endpoint as our other adapters send it rather than as a replacement character.
func latin1Values(values map[string]string) map[string]string {
	out := make(map[string]string, len(values))
	for name, value := range values {
		out[name] = latin1(value)
	}
	return out
}

func latin1(s string) string {
	ascii := true
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			ascii = false
			break
		}
	}
	if ascii {
		return s
	}
	runes := make([]rune, len(s))
	for i := 0; i < len(s); i++ {
		runes[i] = rune(s[i])
	}
	return string(runes)
}

func newRequestID() string {
	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	hexed := hex.EncodeToString(id[:])
	return hexed[0:8] + "-" + hexed[8:12] + "-" + hexed[12:16] + "-" + hexed[16:20] + "-" + hexed[20:]
}
