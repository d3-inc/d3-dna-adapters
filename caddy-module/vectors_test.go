package dna

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
)

const vectorsDir = "../packages/protocol/src/vectors"

func readVectors(t *testing.T, name string, into any) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(vectorsDir, name))
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	if err := json.Unmarshal(data, into); err != nil {
		t.Fatalf("parse %s: %v", name, err)
	}
}

func decodedProfile(t *testing.T, raw json.RawMessage) any {
	t.Helper()
	document, ok := decodeJSON(raw)
	if !ok {
		t.Fatalf("profile does not parse: %s", raw)
	}
	return document
}

// This build has neither the relay nor the standing mechanism.
var buildMechanisms = map[string]bool{}

type profileParseVector struct {
	Name           string          `json:"name"`
	Profile        json.RawMessage `json:"profile"`
	Valid          bool            `json:"valid"`
	Needs          []string        `json:"needs"`
	IgnoredWithout []string        `json:"ignoredWithout"`
}

func (v profileParseVector) acceptedHere() bool {
	for _, mechanism := range v.Needs {
		if !buildMechanisms[mechanism] {
			return false
		}
	}
	for _, mechanism := range v.IgnoredWithout {
		if !buildMechanisms[mechanism] {
			return true
		}
	}
	return v.Valid
}

func TestProfileHostVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name   string  `json:"name"`
			Host   string  `json:"host"`
			Expect *string `json:"expect"`
		} `json:"cases"`
	}
	readVectors(t, "profile-host.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			key, keyed := profileHostOf(vector.Host)
			if keyed != (vector.Expect != nil) || (keyed && key != *vector.Expect) {
				t.Fatalf("got %q %v, want %v", key, keyed, vector.Expect)
			}
		})
	}
}

func TestProfileParseVectors(t *testing.T) {
	var file struct {
		Cases []profileParseVector `json:"cases"`
	}
	readVectors(t, "profile-parse.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			parsed := parseProfile(decodedProfile(t, vector.Profile))
			if want := vector.acceptedHere(); (parsed != nil) != want {
				t.Fatalf("valid = %v, want %v", parsed != nil, want)
			}
		})
	}
}

type localRuleVector struct {
	Name    string `json:"name"`
	Request struct {
		Method  string            `json:"method"`
		URL     string            `json:"url"`
		Headers map[string]string `json:"headers"`
	} `json:"request"`
	Exclude *struct {
		Headers []string `json:"headers"`
		Cookies []string `json:"cookies"`
	} `json:"exclude"`
	Switches *struct {
		Blocks         bool     `json:"blocks"`
		SiteSampleRate *float64 `json:"siteSampleRate"`
	} `json:"switches"`
	Expect struct {
		Kind   string  `json:"kind"`
		RuleID string  `json:"ruleId"`
		Rate   float64 `json:"rate"`
	} `json:"expect"`
}

func (v localRuleVector) switches() localRuleSwitches {
	if v.Switches == nil {
		return localRuleSwitches{blocks: true}
	}
	switches := localRuleSwitches{blocks: v.Switches.Blocks}
	if v.Switches.SiteSampleRate != nil {
		switches.siteSampleRate = *v.Switches.SiteSampleRate
	}
	return switches
}

func (v localRuleVector) exclusions() exclusions {
	if v.Exclude == nil {
		return exclusions{}
	}
	return exclusions{headers: v.Exclude.Headers, cookies: v.Exclude.Cookies}
}

func (v localRuleVector) request() *http.Request {
	method := v.Request.Method
	if method == "" {
		method = http.MethodGet
	}
	r := httptest.NewRequest(method, v.Request.URL, nil)
	for name, value := range v.Request.Headers {
		r.Header.Set(name, value)
	}
	return r
}

var outcomeKinds = map[outcomeKind]string{outcomeNone: "none", outcomeBlock: "block", outcomeSample: "sample"}

func TestLocalRuleVectors(t *testing.T) {
	var file struct {
		Groups []struct {
			Name    string            `json:"name"`
			Profile json.RawMessage   `json:"profile"`
			Cases   []localRuleVector `json:"cases"`
		} `json:"groups"`
	}
	readVectors(t, "local-rules.json", &file)
	for _, group := range file.Groups {
		held := parseProfile(decodedProfile(t, group.Profile))
		if held == nil {
			t.Fatalf("%s: group profile refused", group.Name)
		}
		for _, vector := range group.Cases {
			t.Run(group.Name+"/"+vector.Name, func(t *testing.T) {
				r := vector.request()
				got := outcomeOf(held, factsOf(r, targetOf(r), vector.exclusions()), vector.switches())
				if outcomeKinds[got.kind] != vector.Expect.Kind || got.ruleID != vector.Expect.RuleID ||
					got.rate != vector.Expect.Rate {
					t.Fatalf("got %s %q %v, want %+v", outcomeKinds[got.kind], got.ruleID, got.rate, vector.Expect)
				}
			})
		}
	}
}

func TestHeldValueVectors(t *testing.T) {
	var file struct {
		Cases []struct {
			Name    string            `json:"name"`
			Headers map[string]string `json:"headers"`
			Cookie  string            `json:"cookie"`
			Exclude namesLists        `json:"exclude"`
			Send    namesLists        `json:"send"`
			Expect  struct {
				Headers         map[string]string `json:"headers"`
				Cookies         map[string]string `json:"cookies"`
				Held            namesLists        `json:"held"`
				DroppedUnlisted namesFlags        `json:"droppedUnlisted"`
			} `json:"expect"`
		} `json:"cases"`
	}
	readVectors(t, "held-values.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, vector := range file.Cases {
		t.Run(vector.Name, func(t *testing.T) {
			header := http.Header{}
			for name, value := range vector.Headers {
				header.Set(name, value)
			}
			if vector.Cookie != "" {
				header.Set("Cookie", vector.Cookie)
			}

			sent := forwardAll(header, exclusions{headers: vector.Exclude.Headers, cookies: vector.Exclude.Cookies}, vector.Send)

			want := vector.Expect
			sort.Strings(sent.held.Headers)
			sort.Strings(want.Held.Headers)
			if !reflect.DeepEqual(sent.headers, want.Headers) || !reflect.DeepEqual(sent.cookies, want.Cookies) {
				t.Fatalf("sent %v %v, want %v %v", sent.headers, sent.cookies, want.Headers, want.Cookies)
			}
			if !reflect.DeepEqual(sent.held, want.Held) || sent.unlisted != want.DroppedUnlisted {
				t.Fatalf("held %v %v, want %v %v", sent.held, sent.unlisted, want.Held, want.DroppedUnlisted)
			}
		})
	}
}
