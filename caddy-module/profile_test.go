package dna

import (
	"fmt"
	"strings"
	"testing"
)

func profileFrom(t *testing.T, text string) *profile {
	t.Helper()
	document, ok := decodeJSON([]byte(text))
	if !ok {
		t.Fatalf("not JSON: %s", text)
	}
	return parseProfile(document)
}

func TestGivesAProfileWithoutALifeTheDefaultOne(t *testing.T) {
	if p := profileFrom(t, `{"id":"a","rules":[]}`); p == nil || p.ttlSeconds != profileDefaultTTLSeconds {
		t.Fatalf("profile %+v", p)
	}
}

func TestRefusesMoreRulesThanTheLimit(t *testing.T) {
	rules := make([]string, profileMaxRules+1)
	for i := range rules {
		rules[i] = fmt.Sprintf(`{"id":"r%d","then":"sample","rate":1,"match":{}}`, i)
	}
	if profileFrom(t, `{"id":"a","rules":[`+strings.Join(rules, ",")+`]}`) != nil {
		t.Fatal("accepted 65 rules")
	}
}

func TestRefusesAProfilePastItsSizeLimit(t *testing.T) {
	value := "/" + strings.Repeat("a", profileMaxValueLength-1)
	rules := make([]string, 20)
	for i := range rules {
		rules[i] = fmt.Sprintf(`{"id":"r%d","then":"block","match":{"path":{"op":"exact","value":"%s"}}}`, i, value)
	}
	if profileFrom(t, `{"id":"a","rules":[`+strings.Join(rules, ",")+`]}`) != nil {
		t.Fatal("accepted a profile past 16 KB")
	}
}

func TestRefusesAProfileThatIsNotAnObject(t *testing.T) {
	for _, text := range []string{`null`, `"a"`, `[]`, `1`, `{"id":"a","rules":[],"ttlSeconds":null}`} {
		if profileFrom(t, text) != nil {
			t.Errorf("accepted %s", text)
		}
	}
}

func TestTakesOnlyARateThatIsExactlyOneInAWholeNumber(t *testing.T) {
	for raw, want := range map[string]bool{"0.3333333333333333": true, "0.3": false, "1": true, "0.001": true,
		"0.0004": false, "1.5": false, "-1": false, "0": false, `"0.5"`: false} {
		value, _ := decodeJSON([]byte(raw))
		if _, ok := exactSampleRate(value); ok != want {
			t.Errorf("exactSampleRate(%s) = %v, want %v", raw, ok, want)
		}
	}
}

func TestMeasuresAProfileAsJSONStringifyWritesIt(t *testing.T) {
	for _, text := range []string{
		`{"a":[1,2.5,true,null,"x\"y"],"b":{"c":"é\n"}}`,
		`{"n":1e2,"m":0.0000001,"big":1e21}`,
	} {
		document, _ := decodeJSON([]byte(text))
		want := map[string]int{
			`{"a":[1,2.5,true,null,"x\"y"],"b":{"c":"é\n"}}`: len(`{"a":[1,2.5,true,null,"x\"y"],"b":{"c":"é\n"}}`),
			`{"n":1e2,"m":0.0000001,"big":1e21}`:             len(`{"n":100,"m":1e-7,"big":1e+21}`),
		}[text]
		if got := jsonStringifiedSize(document); got != want {
			t.Errorf("size of %s = %d, want %d", text, got, want)
		}
	}
}

func TestWritesANumberAsJavaScriptDoes(t *testing.T) {
	cases := map[float64]string{12.5: "12.5", 100: "100", 1e21: "1e+21", 1e-7: "1e-7", 0.000001: "0.000001", -0.0: "0"}
	for value, want := range cases {
		if got := jsNumberText(value); got != want {
			t.Errorf("jsNumberText(%v) = %q, want %q", value, got, want)
		}
	}
}

func TestReadsRFC6901EscapesInOrder(t *testing.T) {
	document, _ := decodeJSON([]byte(`{"~1":"tilde-one","/":"slash"}`))
	if got := readPointer(document, "/~01"); got != "tilde-one" {
		t.Fatalf("read %v", got)
	}
}

func TestLiftsOnlyFromAJSONBodyUnderTheCap(t *testing.T) {
	lift := []liftRule{{match: requestMatch{path: &pathTest{op: "exact", value: "/mcp"}}, pointer: "/a", as: "x"}}
	facts := requestFacts{path: "/mcp", hasLocalPath: true, method: "POST"}
	body := []byte(`{"a":"v"}`)

	if got := liftedValues(lift, facts, "text/plain", body); got != nil {
		t.Fatalf("lifted from text: %v", got)
	}
	if got := liftedValues(lift, facts, "application/vnd.api+json; charset=utf-8", body); got["x"] != "v" {
		t.Fatalf("did not lift from +json: %v", got)
	}
	large := []byte(`{"a":"v","pad":"` + strings.Repeat("x", liftBodyMaxBytes) + `"}`)
	if got := liftedValues(lift, facts, "application/json", large); got != nil {
		t.Fatalf("lifted past the cap: %v", got)
	}
	if got := liftedValues(lift, facts, "application/json", []byte(`{"a":"v"} trailing`)); got != nil {
		t.Fatalf("lifted from a body that is not JSON: %v", got)
	}
}

func TestLiftsFromABodyOpeningWithAByteOrderMarkAsTextDecoderReadsIt(t *testing.T) {
	lift := []liftRule{{match: requestMatch{path: &pathTest{op: "exact", value: "/mcp"}}, pointer: "/a", as: "x"}}
	facts := requestFacts{path: "/mcp", hasLocalPath: true, method: "POST"}

	if got := liftedValues(lift, facts, "application/json", []byte("\xef\xbb\xbf{\"a\":\"v\"}")); got["x"] != "v" {
		t.Fatalf("did not lift past a byte order mark: %v", got)
	}
}
