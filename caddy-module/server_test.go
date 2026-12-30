package dna

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

func newVisit(method, target string) *http.Request { return httptest.NewRequest(method, target, nil) }

func (s *testSite) serveThrough(r *http.Request, origin caddyhttp.HandlerFunc) (*httptest.ResponseRecorder, error) {
	recorder := httptest.NewRecorder()
	return recorder, s.handler.ServeHTTP(recorder, r, origin)
}

// serveOverHTTP puts the site behind a real server, for what a recorder cannot show: streaming, upgrades, aborts.
func serveOverHTTP(t *testing.T, site *testSite, origin caddyhttp.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := site.handler.ServeHTTP(w, r, origin); err != nil {
			t.Errorf("ServeHTTP: %v", err)
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func fetch(t *testing.T, url string) (*http.Response, string) {
	t.Helper()
	client := http.Client{Timeout: 5 * time.Second}
	response, err := client.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response, string(body)
}

// talk sends a raw request, then a line once the answer's head is in, and returns the head and the line that follows.
func talk(t *testing.T, server *httptest.Server, request, line string) (head, reply string) {
	t.Helper()
	connection, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = io.WriteString(connection, request)
	reader := bufio.NewReader(connection)
	for !strings.HasSuffix(head, "\r\n\r\n") {
		part, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("after %q: %v", head, err)
		}
		head += part
	}
	_, _ = io.WriteString(connection, line)
	reply, _ = reader.ReadString('\n')
	return head, reply
}
