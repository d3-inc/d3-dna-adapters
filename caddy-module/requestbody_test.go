package dna

import (
	"bufio"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

const againForBody = `{"action":"pass","again":{"send":["body"]}}`

func expectUnreadBody(t *testing.T, call endpointCall, reason string) {
	t.Helper()
	expectBodyField(t, call, map[string]any{"omitted": reason})
	if _, sent := payloadMap(t, call, "headers")[contentDigestHeader]; sent {
		t.Fatal("an unchecked claim was forwarded")
	}
	if dropped, _ := call.payload["droppedHeaders"].([]any); len(dropped) != 1 || dropped[0] != contentDigestHeader {
		t.Fatalf("dropped %v", call.payload["droppedHeaders"])
	}
}

func openUpload(body io.Reader) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "https://shop.example/chat", body)
	r.Header.Set("Content-Digest", "sha-256=:forged:")
	return r
}

func TestAsksWithoutWaitingForAnUploadThatStaysOpen(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(againForBody), answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)
	site.handler.bodyWait = 30 * time.Millisecond
	body, client := io.Pipe()
	go func() {
		_, _ = io.WriteString(client, "first ")
		for len(endpoint.recorded()) < 2 {
			time.Sleep(time.Millisecond)
		}
		_, _ = io.WriteString(client, "second ")
		_, _ = io.WriteString(client, "third")
		_ = client.Close()
	}()

	expectEdge(t, site.serve(openUpload(body)), http.StatusOK, modePass)

	expectUnreadBody(t, endpoint.recorded()[1], omittedUnreadable)
	if site.bodies[0] != "first second third" {
		t.Fatalf("origin body %q", site.bodies[0])
	}
}

func TestReadsNothingOfARequestItCannotWaitFor(t *testing.T) {
	cases := map[string]func(*http.Request){
		"an upgrade": func(r *http.Request) { r.Header.Set("Upgrade", "websocket") },
		"gRPC":       func(r *http.Request) { r.Header.Set("Content-Type", "Application/gRPC+proto") },
		"a tunnel":   func(r *http.Request) { r.Method = http.MethodConnect },
		"a GET":      func(r *http.Request) { r.Method = http.MethodGet },
	}
	for name, shape := range cases {
		t.Run(name, func(t *testing.T) {
			endpoint := newFakeEndpoint(t, answered(againForBody), answered(passAnswer))
			site := newTestSite(t, Handler{}, endpoint)
			site.handler.bodyWait = time.Hour
			read := false
			r := openUpload(io.MultiReader(readerFunc(func([]byte) (int, error) {
				read = true
				return 0, io.EOF
			}), strings.NewReader("late")))
			shape(r)

			if err := site.handler.ServeHTTP(httptest.NewRecorder(), r, caddyhttp.HandlerFunc(
				func(_ http.ResponseWriter, forwarded *http.Request) error {
					if read {
						t.Error("the body was read before the origin")
					}
					if got, _ := io.ReadAll(forwarded.Body); string(got) != "late" {
						t.Errorf("origin body %q", got)
					}
					return nil
				})); err != nil {
				t.Fatal(err)
			}

			expectUnreadBody(t, endpoint.recorded()[1], omittedUnreadable)
		})
	}
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(b []byte) (int, error) { return f(b) }

func TestPassesOnABodyThatBreaksOffAsItCame(t *testing.T) {
	broken := errors.New("connection reset")
	endpoint := newFakeEndpoint(t, answered(againForBody), answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)
	r := openUpload(io.MultiReader(strings.NewReader("half"),
		readerFunc(func([]byte) (int, error) { return 0, broken })))

	var got []byte
	var readErr error
	if err := site.handler.ServeHTTP(httptest.NewRecorder(), r, caddyhttp.HandlerFunc(
		func(_ http.ResponseWriter, forwarded *http.Request) error {
			got, readErr = io.ReadAll(forwarded.Body)
			return nil
		})); err != nil {
		t.Fatal(err)
	}

	expectUnreadBody(t, endpoint.recorded()[1], omittedUnreadable)
	if string(got) != "half" || !errors.Is(readErr, broken) {
		t.Fatalf("origin read %q, %v", got, readErr)
	}
}

func TestReadsABodyOfUnknownLengthToTheCap(t *testing.T) {
	large := strings.Repeat("0123456", bufferedBodyMaxBytes/4)
	endpoint := newFakeEndpoint(t, answered(againForBody), answered(passAnswer))
	site := newTestSite(t, Handler{}, endpoint)

	site.serve(openUpload(io.MultiReader(strings.NewReader(large))))

	expectUnreadBody(t, endpoint.recorded()[1], omittedTooLarge)
	if site.bodies[0] != large {
		t.Fatalf("origin got %d bytes, want %d", len(site.bodies[0]), len(large))
	}
}

func TestAnswersAnHTTP1ClientThatIsStillUploading(t *testing.T) {
	endpoint := newFakeEndpoint(t, answered(`{"action":"block"}`))
	site := newTestSite(t, Handler{}, endpoint)
	site.handler.bodyWait = 30 * time.Millisecond
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = site.handler.ServeHTTP(w, r, caddyhttp.HandlerFunc(site.origin))
	}))
	defer server.Close()
	client, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	_ = client.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = io.WriteString(client, "POST /chat HTTP/1.1\r\nHost: shop.example\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nfirst\r\n")

	response, err := http.ReadResponse(bufio.NewReader(client), nil)

	if err != nil || response.StatusCode != http.StatusForbidden {
		t.Fatalf("answer %v, %v", response, err)
	}
}
