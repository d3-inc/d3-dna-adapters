package dna

import (
	"bufio"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

type htmlInsertVector struct {
	Name     string          `json:"name"`
	Method   string          `json:"method"`
	Status   int             `json:"status"`
	Headers  headerLines     `json:"headers"`
	Body     string          `json:"body"`
	Steps    json.RawMessage `json:"steps"`
	After    string          `json:"after"`
	Gone     []string        `json:"gone"`
	Outcomes []string        `json:"outcomes"`
}

// serveInParts sends the vector's page through the writer, one part a write, with a flush after each.
func (v htmlInsertVector) serveInParts(t *testing.T, parts ...string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	r := newVisit(v.Method, "https://shop.example/")
	writer := newTaggedWriter(recorder, r, originPass{mode: modePass, steps: stepsOf(t, "response", v.Steps)})
	for name, values := range v.Headers.header() {
		writer.Header()[name] = values
	}
	writer.WriteHeader(v.Status)
	for _, part := range parts {
		if n, err := io.WriteString(writer, part); n != len(part) || err != nil {
			t.Fatalf("wrote %d of %d: %v", n, len(part), err)
		}
		writer.Flush()
	}
	if err := writer.finish(nil); err != nil {
		t.Fatal(err)
	}
	return recorder
}

func TestHTMLInsertVectors(t *testing.T) {
	var file struct {
		Cases []htmlInsertVector `json:"cases"`
	}
	readVectors(t, "html-insert.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			whole := vector.serveInParts(t, vector.Body)
			if got := whole.Body.String(); got != vector.After {
				t.Fatalf("got  %s\nwant %s", got, vector.After)
			}
			for _, name := range vector.Gone {
				if whole.Header().Get(name) != "" {
					t.Errorf("%s stayed", name)
				}
			}
			for i := range len(vector.Body) {
				if got := vector.serveInParts(t, vector.Body[:i], vector.Body[i:]).Body.String(); got != vector.After {
					t.Fatalf("split at %d: %s", i, got)
				}
			}
			if got := vector.serveInParts(t, strings.Split(vector.Body, "")...).Body.String(); got != vector.After {
				t.Fatalf("byte by byte: %s", got)
			}
			header := vector.Headers.header()
			outcomes, _ := runResponseSteps(header, answerOf(vector.Status, vector.Method, header),
				stepsOf(t, "response", vector.Steps), "https://shop.example")
			expectOutcomes(t, outcomes, vector.Outcomes)
		})
	}
}

// Each page holds `@` where a tag belongs; the scanner must put it nowhere else.
func TestReadsAPageAsABrowserDoes(t *testing.T) {
	for name, each := range map[string]struct{ at, page string }{
		"a comment its opening dashes close":     {"head-start", `<!--><head>@</head>`},
		"a comment its opening dashes close (2)": {"head-start", `<!---><head>@</head>`},
		"a comment that ends in a bang":          {"head-start", `<!-- <head> --!><head>@`},
		"a bang after the opening dashes alone":  {"head-start", `<!--!> <head> --><head>@`},
		"a doctype that holds a comment opening": {"head-start", `<!doctype <!-- ><head>@`},
		"a processing instruction":               {"head-start", `<?xml <head a?><head>@`},
		"an end tag that is a comment":           {"head-start", `</ <head ><head>@`},
		"an empty end tag":                       {"head-start", `</><head>@`},
		"a quote inside an attribute's name":     {"head-start", `<a b"c><head>@`},
		"a quote after a value":                  {"head-start", `<a b=c"><head>@`},
		"an attribute with an empty value":       {"head-start", `<a b=><head>@`},
		"a slash before a quote":                 {"head-start", `<a /"><head>@`},
		"spaces around an equals sign":           {"head-start", `<a b = "<head>"><head>@`},
		"a tag inside a value":                   {"body-end", `<body><a b='</body>' c=</body></a>@</body>`},
		"a second opening bracket":               {"head-start", `a < b <<head>@`},
		"an escaped script":                      {"body-end", `<body><script><!-- </script>@</body>`},
		"a script inside an escaped script":      {"body-end", `<body><script><!--<script> </script></body>--></script>@</body>`},
		"a script inside, never closed":          {"body-end", `<body><script><!--<script></script></body></script>@</body>`},
		"a script comment its dashes close":      {"body-end", `<body><script><!--><script></script>@</body>`},
		"an end tag longer than the script's":    {"body-end", `<body><script></scripts></body></script >@</body>`},
		"a longer name than any looked for":      {"head-start", `<headheadheadhead><head>@`},
		"a noscript":                             {"head-end", `<head><noscript></head></noscript>@</head>`},
		"a frame's fallback":                     {"body-end", `<body><iframe></body></iframe>@</body>`},
		"text that never ends":                   {"body-end", `<body><plaintext></body></plaintext></body>`},
		"a second head":                          {"head-start", `<head>@</head><head></head>`},
		"a second end of the body":               {"body-end", `<body>@</body></body>`},
		"an end tag of no head":                  {"head-end", `</head><p>`},
		"a page that ends inside a tag":          {"head-end", `<head></hea`},
		"a name that only starts like the head":  {"head-end", `<head></h></header>@</head/>`},
	} {
		t.Run(name, func(t *testing.T) {
			page, want := strings.ReplaceAll(each.page, "@", ""), strings.ReplaceAll(each.page, "@", "[tag]")
			for size := 1; size <= len(page); size++ {
				scanner := newHTMLScanner(map[string]string{each.at: "[tag]"})
				var got strings.Builder
				for rest := page; rest != ""; rest = rest[min(size, len(rest)):] {
					got.Write(scanner.feed([]byte(rest[:min(size, len(rest))])))
				}
				got.Write(scanner.rest())
				if got.String() != want {
					t.Fatalf("in parts of %d: %s\nwant %s", size, got.String(), want)
				}
			}
		})
	}
}

func TestHoldsBackNoMoreThanTheStartOfAnEndTag(t *testing.T) {
	scanner := newHTMLScanner(map[string]string{"body-end": "[tag]"})
	in, out := 0, 0
	page := `<body>` + strings.Repeat(`<p title="</body>">text</p></b></bod></bodyx>`, 1000)
	for i := range len(page) {
		in++
		out += len(scanner.feed([]byte{page[i]}))
		if in-out > len("</body") {
			t.Fatalf("held %d bytes at %d", in-out, i)
		}
	}
}

func TestWritesATagWithTheSchemeTheVisitorUsed(t *testing.T) {
	for name, each := range map[string]struct {
		target    string
		forwarded string
		trusted   bool
		want      string
	}{
		"TLS here":                    {"https://Shop.Example:8443/", "", false, "https://shop.example:8443"},
		"plain":                       {"http://shop.example/", "", false, "http://shop.example"},
		"TLS at a trusted proxy":      {"http://shop.example/", "https", true, "https://shop.example"},
		"a visitor's own claim":       {"https://shop.example/", "http", false, "https://shop.example"},
		"a scheme no page is sent by": {"https://shop.example/", "javascript", true, "https://shop.example"},
	} {
		r := newVisit(http.MethodGet, each.target)
		r.Header.Set("X-Forwarded-Proto", each.forwarded)
		r = r.WithContext(context.WithValue(r.Context(), caddyhttp.VarsCtxKey,
			map[string]any{caddyhttp.TrustedProxyVarKey: each.trusted}))
		if got := siteOriginOf(r); got != each.want {
			t.Errorf("%s: %q, want %q", name, got, each.want)
		}
	}
}

func TestWritesAttributesInTheProtocolsOrder(t *testing.T) {
	steps := stepsOf(t, "response", json.RawMessage(`[{"do":"html.insert","at":"head-end","tag":"link",
		"attrs":{"title":"t","href":"/a","type":"text/plain","rel":"alternate","hreflang":"en"}}]`))

	for range 20 {
		if got := renderTag(steps[0].insert, "https://s.example"); got !=
			`<link rel="alternate" href="https://s.example/a" type="text/plain" title="t" hreflang="en">` {
			t.Fatalf("tag %s", got)
		}
	}
}

const insertPlan = `{"response":[{"do":"html.insert","at":"body-start","tag":"meta","attrs":{"name":"d","content":"1"}}]}`

func TestInsertsATagIntoAPageAsItStreams(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(insertPlan)))
	next := make(chan bool)
	goOn := sync.OnceFunc(func() { close(next) })
	defer goOn()
	server := serveOverHTTP(t, site, func(w http.ResponseWriter, r *http.Request) error {
		if got := r.Header.Get("Accept-Encoding"); got != "identity" {
			t.Errorf("asked the origin for %q", got)
		}
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<body>first\n")
		w.(http.Flusher).Flush()
		<-next
		_, _ = io.WriteString(w, "second</bo")
		return nil
	})
	response, err := (&http.Client{Timeout: 10 * time.Second}).Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	reader := bufio.NewReader(response.Body)

	line := make(chan string, 1)
	go func() { first, _ := reader.ReadString('\n'); line <- first }()
	select {
	case got := <-line:
		if got != "<body><meta name=\"d\" content=\"1\">first\n" {
			t.Fatalf("first part %q", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the page did not stream")
	}
	goOn()
	if rest, err := io.ReadAll(reader); err != nil || string(rest) != "second</bo" {
		t.Fatalf("rest %q, %v", rest, err)
	}
	expectReceipt(t, response.Header)
}

func TestAsksForAnyEncodingWhereNoPageIsEdited(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t,
		passWithPlan(`{"response":[{"do":"header.set","name":"x-a","value":"1"}]}`)))
	r := newVisit(http.MethodGet, "https://shop.example/")
	r.Header.Set("Accept-Encoding", "br")

	site.serve(r)

	if got := site.onlyOriginRequest().Header.Get("Accept-Encoding"); got != "br" {
		t.Fatalf("origin was asked for %q", got)
	}
}

func TestLeavesAPageTheOriginCompressedAnyway(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(insertPlan)))
	site.response = func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("ETag", `"a"`)
		compressed := gzip.NewWriter(w)
		_, _ = io.WriteString(compressed, "<body>page")
		_ = compressed.Close()
	}

	response := site.get("https://shop.example/")

	page, err := gzip.NewReader(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if text, _ := io.ReadAll(page); string(text) != "<body>page" || response.Header().Get("ETag") != `"a"` {
		t.Fatalf("page %q, headers %v", text, response.Header())
	}
}

func TestReadsWhetherAPageCanBeEditedFromTheHeadersItCameWith(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(`{"response":[
		{"do":"header.remove","name":"cache-control"},`+strings.TrimPrefix(insertPlan, `{"response":[`))))
	site.response = func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Cache-Control", "no-transform")
		_, _ = io.WriteString(w, "<body>page")
	}

	if got := site.get("https://shop.example/").Body.String(); got != "<body>page" {
		t.Fatalf("page %q", got)
	}
}
