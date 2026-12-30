package dna

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"time"
)

const (
	decisionResponseMaxBytes = 1 << 20
	adapterNameHeader        = "dna-adapter"
)

var errRepeatedAgain = errors.New("the decision asked for another call twice in a row")

// decision holds what this build reads of an answer. Optional fields of the wrong type read as absent, as an
// adapter must ignore what it does not understand.
type decision struct {
	action   string
	ruleID   string
	tier     string
	identity string
	payment  *paymentInstruction
	profile  json.RawMessage
	again    json.RawMessage
	plan     json.RawMessage
}

type paymentInstruction struct {
	status     int
	hasStatus  bool
	headers    map[string]string
	body       string
	setCookies []string
}

type decisionClient struct {
	http        *http.Client
	endpoint    string
	apiKey      string
	adapterName string
}

type errorStatus struct {
	status int
	reason string
}

func (e errorStatus) Error() string {
	if e.reason == "" {
		return fmt.Sprintf("decision endpoint HTTP %d", e.status)
	}
	return fmt.Sprintf("decision endpoint HTTP %d (%s)", e.status, e.reason)
}

func (c decisionClient) decide(ctx context.Context, payload decisionPayload, budget time.Duration, sampleRate string) (decision, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return decision{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return decision{}, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+c.apiKey)
	request.Header.Set(adapterNameHeader, c.adapterName)
	if sampleRate != "" {
		request.Header.Set(sampleRateHeader, sampleRate)
	}

	response, err := c.http.Do(request)
	if err != nil {
		return decision{}, err
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(response.Body, decisionResponseMaxBytes+1))
	if err != nil {
		return decision{}, err
	}
	if response.StatusCode != http.StatusOK {
		return decision{}, errorStatus{status: response.StatusCode, reason: errorReasonOf(answer)}
	}
	if len(answer) > decisionResponseMaxBytes {
		return decision{}, errors.New("decision answer past its size cap")
	}
	return parseDecision(answer)
}

func errorReasonOf(body []byte) string {
	var parsed struct {
		Error any `json:"error"`
	}
	if json.Unmarshal(body, &parsed) != nil {
		return ""
	}
	reason, _ := parsed.Error.(string)
	return reason
}

func parseDecision(body []byte) (decision, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		return decision{}, errors.New("decision answer is not a JSON object")
	}
	parsed := decision{
		action:  stringField(fields, "action"),
		ruleID:  stringField(fields, "ruleId"),
		profile: fields["profile"],
		again:   fields["again"],
		plan:    fields["plan"],
	}
	if parsed.action != "pass" && parsed.action != "block" {
		return decision{}, errors.New("decision answer has no pass or block")
	}
	if verdict := objectField(fields, "verdict"); verdict != nil {
		parsed.tier = stringField(verdict, "tier")
		parsed.identity = stringField(verdict, "identity")
	}
	if raw, present := fields["payment"]; present {
		parsed.payment = parsePayment(raw)
	}
	return parsed, nil
}

func parsePayment(raw json.RawMessage) *paymentInstruction {
	instruction := &paymentInstruction{}
	fields := objectOf(raw)
	if fields == nil {
		return instruction
	}
	if status, ok := wholeNumberField(fields, "status"); ok {
		instruction.status, instruction.hasStatus = status, true
	}
	instruction.body = stringField(fields, "body")
	if headers := objectField(fields, "headers"); headers != nil {
		instruction.headers = map[string]string{}
		for name := range headers {
			if value := stringField(headers, name); value != "" {
				instruction.headers[name] = value
			}
		}
	}
	var cookies []json.RawMessage
	if json.Unmarshal(fields["setCookies"], &cookies) == nil {
		for _, each := range cookies {
			var cookie string
			if json.Unmarshal(each, &cookie) == nil {
				instruction.setCookies = append(instruction.setCookies, cookie)
			}
		}
	}
	return instruction
}

func stringField(fields map[string]json.RawMessage, name string) string {
	var value string
	if json.Unmarshal(fields[name], &value) != nil {
		return ""
	}
	return value
}

func wholeNumberField(fields map[string]json.RawMessage, name string) (int, bool) {
	var value float64
	if json.Unmarshal(fields[name], &value) != nil || value != math.Trunc(value) || math.Abs(value) > 1e6 {
		return 0, false
	}
	return int(value), true
}

func objectField(fields map[string]json.RawMessage, name string) map[string]json.RawMessage {
	return objectOf(fields[name])
}

func objectOf(raw json.RawMessage) map[string]json.RawMessage {
	var fields map[string]json.RawMessage
	if raw == nil || json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	return fields
}

// asksAgain holds only for an object on a pass without a payment: `true` or `null` is not an `again`.
func asksAgain(d decision) bool {
	var again map[string]json.RawMessage
	return d.action == "pass" && d.payment == nil && json.Unmarshal(d.again, &again) == nil && again != nil
}

// againAsksFor ignores a name in `send` this build does not know, and a `send` that is not a list.
func againAsksFor(d decision, wanted string) bool {
	var send []any
	if json.Unmarshal(objectOf(d.again)["send"], &send) != nil {
		return false
	}
	for _, name := range send {
		if name == wanted {
			return true
		}
	}
	return false
}

// againBudget is the budget the `again` asks for, within the request kind's bounds, unless the site set its own.
func againBudget(d decision, paying bool, budgets decisionBudgets, siteChose bool) time.Duration {
	own := budgets.forRequest(paying)
	if siteChose {
		return own
	}
	bounds := decisionBudgetBounds
	if paying {
		bounds = payingBudgetBounds
	}
	var asked struct {
		BudgetMs *float64 `json:"budgetMs"`
	}
	if json.Unmarshal(d.again, &asked) != nil || asked.BudgetMs == nil {
		return own
	}
	ms := math.Round(*asked.BudgetMs)
	ms = math.Min(math.Max(ms, float64(bounds.min.Milliseconds())), float64(bounds.max.Milliseconds()))
	return time.Duration(ms) * time.Millisecond
}

func formatSampleRate(rate float64) string {
	return strconv.FormatFloat(rate, 'g', -1, 64)
}
