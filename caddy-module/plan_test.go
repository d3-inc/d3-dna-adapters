package dna

import (
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

func stepsOf(t *testing.T, phase string, steps json.RawMessage) []planStep {
	t.Helper()
	parsed, ok := parsePlan(json.RawMessage(`{"` + phase + `":` + string(steps) + `}`))
	if !ok {
		t.Fatalf("plan refused: %s", steps)
	}
	if phase == "request" {
		return parsed.request
	}
	return parsed.response
}

// planReading is `none` for a refused plan, `some` where a step was not read, and `all`.
func planReading(parsed plan, ok bool) string {
	if !ok {
		return "none"
	}
	for _, step := range append(append([]planStep{}, parsed.request...), parsed.response...) {
		if step.do == stepUnread {
			return "some"
		}
	}
	return "all"
}

func TestPlanParseVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name  string          `json:"name"`
			Plan  json.RawMessage `json:"plan"`
			Reads string          `json:"reads"`
		} `json:"cases"`
	}
	readVectors(t, "plan-parse.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			if got := planReading(parsePlan(vector.Plan)); got != vector.Reads {
				t.Fatalf("reads %s, want %s", got, vector.Reads)
			}
		})
	}
}

func TestRefusesAPlanOfNoKnownShape(t *testing.T) {
	for name, raw := range map[string]string{
		"null":               `null`,
		"a list":             `[]`,
		"past the size cap":  `{"later":"` + strings.Repeat("x", planMaxBytes) + `"}`,
		"past the step list": `{"response":[` + strings.TrimSuffix(strings.Repeat(`{"do":"x"},`, planMaxSteps+1), ",") + `]}`,
	} {
		if _, ok := parsePlan(json.RawMessage(raw)); ok {
			t.Errorf("accepted %s", name)
		}
	}
}

func TestReadsAnyMustButAnAbsentOrFalseOneAsRequired(t *testing.T) {
	for must, want := range map[string]bool{
		``: false, `,"must":false`: false, `,"must":true`: true, `,"must":"no"`: true, `,"must":null`: true,
	} {
		steps := stepsOf(t, "response", json.RawMessage(`[{"do":"later"`+must+`}]`))
		if steps[0].do != stepUnread || steps[0].isRequired() != want {
			t.Errorf("%q read as %+v", must, steps[0])
		}
	}
}

func TestKeepsAJSONInsertAsThePlanWroteIt(t *testing.T) {
	steps := stepsOf(t, "response", json.RawMessage(
		`[{"do":"later"},{"do":"html.insert","at":"head-end","tag":"json","json":{"z":1,"a":{"y":2,"b":3}}}]`))

	if got := string(steps[1].insert.json); got != `{"z":1,"a":{"y":2,"b":3}}` {
		t.Fatalf("json %s", got)
	}
}

type headerLines map[string][]string

// UnmarshalJSON reads a header's value, or a list of them.
func (h *headerLines) UnmarshalJSON(data []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*h = headerLines{}
	for name, value := range raw {
		var one string
		var several []string
		if json.Unmarshal(value, &one) == nil {
			several = []string{one}
		} else if err := json.Unmarshal(value, &several); err != nil {
			return err
		}
		(*h)[name] = several
	}
	return nil
}

func (h headerLines) header() http.Header {
	header := http.Header{}
	for name, values := range h {
		for _, value := range values {
			header.Add(name, value)
		}
	}
	return header
}

func expectHeaders(t *testing.T, header http.Header, want map[string]*string) {
	t.Helper()
	for name, value := range want {
		got := header.Values(name)
		if value == nil && len(got) == 0 {
			continue
		}
		if value == nil || strings.Join(got, ", ") != *value || len(got) == 0 {
			t.Errorf("%s = %q", name, got)
		}
	}
}

func expectOutcomes(t *testing.T, got []stepOutcome, want []string) {
	t.Helper()
	var names []string
	for _, outcome := range got {
		names = append(names, string(outcome))
	}
	if !reflect.DeepEqual(names, want) {
		t.Errorf("outcomes %v, want %v", names, want)
	}
}

func TestResponseStepVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name     string             `json:"name"`
			Status   int                `json:"status"`
			Headers  headerLines        `json:"headers"`
			Steps    json.RawMessage    `json:"steps"`
			After    map[string]*string `json:"after"`
			Outcomes []string           `json:"outcomes"`
		} `json:"cases"`
	}
	readVectors(t, "response-steps.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			header := vector.Headers.header()
			answer := answerOf(vector.Status, http.MethodGet, header)

			outcomes, _ := runResponseSteps(header, answer, stepsOf(t, "response", vector.Steps), "https://shop.example")

			expectOutcomes(t, outcomes, vector.Outcomes)
			expectHeaders(t, header, vector.After)
		})
	}
}

func TestReplacesAHeaderAHandlerWroteUncanonicalized(t *testing.T) {
	header := http.Header{"x-robots-tag": {"all"}}

	runResponseSteps(header, originAnswer{status: 200}, stepsOf(t, "response",
		json.RawMessage(`[{"do":"header.set","name":"x-robots-tag","value":"noai"}]`)), "https://shop.example")

	if len(header) != 1 || header.Get("X-Robots-Tag") != "noai" {
		t.Fatalf("headers %v", header)
	}
}

func TestAppendsAfterAValueAHandlerWroteUncanonicalized(t *testing.T) {
	header := http.Header{"x-order": {"origin"}}
	runResponseSteps(header, originAnswer{status: 200}, []planStep{{do: stepHeaderAppend, name: "x-order", value: "dna"}}, "")

	if got := header.Values("X-Order"); len(header) != 1 || strings.Join(got, ", ") != "origin, dna" {
		t.Fatalf("got %v", header)
	}
}

func TestFindsNoWholeBodyToEdit(t *testing.T) {
	cases := map[string]struct {
		status int
		method string
		header http.Header
		want   bool
	}{
		"a page":                  {200, "GET", http.Header{}, true},
		"an identity encoding":    {200, "GET", http.Header{"Content-Encoding": {"Identity"}}, true},
		"a HEAD answer":           {200, "HEAD", http.Header{}, false},
		"an empty status":         {204, "GET", http.Header{}, false},
		"part of a page":          {206, "GET", http.Header{}, false},
		"a range":                 {200, "GET", http.Header{"Content-Range": {"bytes 0-1/9"}}, false},
		"a compressed page":       {200, "GET", http.Header{"Content-Encoding": {"gzip"}}, false},
		"a page not to transform": {200, "GET", http.Header{"Cache-Control": {"public", "No-Transform"}}, false},
	}
	for name, each := range cases {
		if got := holdsWholeBody(each.status, each.method, each.header); got != each.want {
			t.Errorf("%s: %v, want %v", name, got, each.want)
		}
	}
}

const testReceipt = `"payment":{"headers":{"payment-response":"r"},"setCookies":["__Host-d3pay=t"]}`

func passWithPlan(plan string) endpointAnswer {
	return answered(`{"action":"pass",` + testReceipt + `,"plan":` + plan + `}`)
}

func expectReceipt(t *testing.T, header http.Header) {
	t.Helper()
	if header.Get("Payment-Response") != "r" || !contains(header.Values("Set-Cookie"), "__Host-d3pay=t") {
		t.Fatalf("no receipt in %v", header)
	}
}

func TestRunsThePlansHeaderStepsBeforeOurOwnHeaders(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(`{"report":true,"response":[
		{"do":"header.append","name":"link","value":"</a>; rel=\"alternate\""},
		{"do":"header.set","name":"cache-control","value":"public, max-age=60"},
		{"do":"header.remove","name":"x-powered-by"},
		{"do":"header.set","name":"x-missing","value":"1","when":{"status":[404]}},
		{"do":"later"}]}`)))
	site.response = func(w http.ResponseWriter) {
		w.Header().Set("Link", "</b>")
		w.Header().Set("X-Powered-By", "PHP")
		w.Header().Set("Set-Cookie", "site=1")
		_, _ = w.Write([]byte("page"))
	}

	response := site.get("https://shop.example/")

	expectEdge(t, response, http.StatusOK, modePass)
	expectReceipt(t, response.Header())
	expectHeaders(t, response.Header(), map[string]*string{
		"link": ptr(`</b>, </a>; rel="alternate"`), "cache-control": ptr("private, max-age=60"),
		"x-powered-by": nil, "x-missing": nil, "set-cookie": ptr("site=1, __Host-d3pay=t"),
	})
	if response.Body.String() != "page" {
		t.Fatalf("body %q", response.Body.String())
	}
}

func TestAnswers502BeforeTheOriginForARequiredStepItCannotRead(t *testing.T) {
	for name, plan := range map[string]string{
		"on the request":  `{"request":[{"do":"later","must":true}]}`,
		"on the response": `{"response":[{"do":"later","must":true}]}`,
		"a protected one": `{"response":[{"do":"header.remove","name":"content-security-policy","must":true}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(plan)))

			response := site.get("https://shop.example/")

			expectEdge(t, response, http.StatusBadGateway, modeFailClosed)
			expectJSON(t, response, `{"error":"step_unavailable"}`)
			expectReceipt(t, response.Header())
			if len(site.reached) != 0 || response.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("origin reached %d times, headers %v", len(site.reached), response.Header())
			}
		})
	}
}

const requiredResponseRelay = `{"response":[{"do":"relay","to":"edit","onFail":"error"}]}`

func TestAnswers502InPlaceOfAnOriginAnswerARequiredStepCannotChange(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(requiredResponseRelay)))
	site.response = func(w http.ResponseWriter) {
		w.Header().Set("Set-Cookie", "site=1")
		w.Header().Set("Content-Length", "11")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("origin page"))
		w.(http.Flusher).Flush()
	}

	response := site.get("https://shop.example/")

	expectEdge(t, response, http.StatusBadGateway, modeFailClosed)
	expectJSON(t, response, `{"error":"step_unavailable"}`)
	expectReceipt(t, response.Header())
	expectHeaders(t, response.Header(), map[string]*string{"content-length": nil, "set-cookie": ptr("__Host-d3pay=t")})
}

func TestStopsAnOriginWhoseAnswerWasRefusedAndEndsThe502(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(requiredResponseRelay)))
	server := serveOverHTTP(t, site, func(w http.ResponseWriter, r *http.Request) error {
		w.WriteHeader(http.StatusOK)
		<-r.Context().Done()
		panic(http.ErrAbortHandler)
	})

	response, body := fetch(t, server.URL+"/feed")

	if response.StatusCode != http.StatusBadGateway || strings.TrimSpace(body) != `{"error":"step_unavailable"}` {
		t.Fatalf("got %d %q", response.StatusCode, body)
	}
}

func TestLetsAnOriginCutItsOwnAnswerShort(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t,
		passWithPlan(`{"response":[{"do":"header.set","name":"x-a","value":"1"}]}`)))
	defer func() {
		if recover() != http.ErrAbortHandler {
			t.Fatal("the origin's abort was swallowed")
		}
	}()

	site.response = func(http.ResponseWriter) { panic(http.ErrAbortHandler) }
	site.get("https://shop.example/")
}

func TestAnswersARefusedPlanAsAFailedCall(t *testing.T) {
	const refused = `{"request":"later"}`
	cases := map[string]struct {
		config Handler
		header string
		status int
		mode   string
	}{
		"open":   {Handler{}, "", http.StatusOK, modeFailOpen},
		"closed": {Handler{FailMode: "closed"}, "", http.StatusForbidden, modeFailClosed},
		"paying": {Handler{}, "X-Payment", http.StatusBadGateway, modeFailClosed},
	}
	for name, each := range cases {
		t.Run(name, func(t *testing.T) {
			site := newTestSite(t, each.config, newFakeEndpoint(t, passWithPlan(refused)))
			r := newVisit(http.MethodGet, "https://shop.example/")
			if each.header != "" {
				r.Header.Set(each.header, "p")
			}

			response := site.serve(r)

			expectEdge(t, response, each.status, each.mode)
			expectReceipt(t, response.Header())
		})
	}
}

func TestNeverFailsOpenOnARefusedPlanWhoseProfileMakesTheRequestPay(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, answered(`{"action":"pass","plan":null,"profile":{"id":"p","rules":[],
		"credentials":[{"header":{"x-site-pay":{"op":"present"}}}]}}`)))
	r := newVisit(http.MethodGet, "https://shop.example/")
	r.Header.Set("X-Site-Pay", "1")

	expectEdge(t, site.serve(r), http.StatusBadGateway, modeFailClosed)
}

func TestRunsNoPlanOnABlockOrAPaymentAnswer(t *testing.T) {
	const plan = `"plan":{"response":[{"do":"header.set","name":"x-a","value":"1"}]}`
	for name, each := range map[string]struct {
		body   string
		status int
	}{
		"a block":   {`{"action":"block",` + plan + `}`, http.StatusForbidden},
		"a payment": {`{"action":"pass","payment":{"status":402},` + plan + `}`, http.StatusPaymentRequired},
	} {
		t.Run(name, func(t *testing.T) {
			response := newTestSite(t, Handler{}, newFakeEndpoint(t, answered(each.body))).get("https://shop.example/")

			if response.Code != each.status || response.Header().Get("X-A") != "" {
				t.Fatalf("got %d %v", response.Code, response.Header())
			}
		})
	}
}

func TestRunsHeaderStepsOnAnErrorCaddyAnswersFor(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(`{"response":[
		{"do":"header.set","name":"x-missing","value":"1","when":{"status":[404]}},
		{"do":"relay","to":"edit","onFail":"error"}]}`)))
	notFound := caddyhttp.Error(http.StatusNotFound, errors.New("no file"))

	recorder, err := site.serveThrough(newVisit(http.MethodGet, "https://shop.example/a"),
		func(http.ResponseWriter, *http.Request) error { return notFound })

	if !errors.Is(err, notFound) || recorder.Header().Get("X-Missing") != "1" {
		t.Fatalf("error %v, headers %v", err, recorder.Header())
	}
	expectReceipt(t, recorder.Header())
}

func TestPassesAProtocolSwitchUntouched(t *testing.T) {
	site := newTestSite(t, Handler{}, newFakeEndpoint(t, passWithPlan(`{"response":[
		{"do":"header.set","name":"x-a","value":"1"},{"do":"relay","to":"edit","onFail":"error"}]}`)))
	server := serveOverHTTP(t, site, func(w http.ResponseWriter, _ *http.Request) error {
		w.Header().Set("Upgrade", "echo")
		w.Header().Set("Connection", "Upgrade")
		w.WriteHeader(http.StatusSwitchingProtocols)
		connection, buffered, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return err
		}
		defer connection.Close()
		line, _ := buffered.ReadString('\n')
		_, _ = buffered.WriteString("echo " + line)
		return buffered.Flush()
	})

	head, echoed := talk(t, server, "GET /socket HTTP/1.1\r\nHost: shop.example\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n", "hi\n")

	if !strings.HasPrefix(head, "HTTP/1.1 101") || strings.Contains(strings.ToLower(head), "x-a:") || echoed != "echo hi\n" {
		t.Fatalf("head %q, echo %q", head, echoed)
	}
}
