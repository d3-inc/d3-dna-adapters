package dna

import (
	"testing"
	"time"
)

func TestRefusesADecisionWithoutPassOrBlock(t *testing.T) {
	for _, body := range []string{`{}`, `{"action":"allow"}`, `{"action":1}`, `[]`, `null`, `nope`} {
		if _, err := parseDecision([]byte(body)); err == nil {
			t.Errorf("accepted %s", body)
		}
	}
}

func TestIgnoresOptionalFieldsOfTheWrongType(t *testing.T) {
	parsed, err := parseDecision([]byte(`{"action":"block","ruleId":5,"verdict":"x","payment":{"status":"402"},"future":1}`))
	if err != nil || parsed.ruleID != "" || parsed.payment == nil || parsed.payment.hasStatus {
		t.Fatalf("parsed %+v, %v", parsed, err)
	}
}

func TestHoldsTheAskedBudgetWithinTheRequestsBounds(t *testing.T) {
	budgets := decisionBudgets{decision: 5 * time.Second, paying: 15 * time.Second}
	cases := []struct {
		again  string
		paying bool
		want   time.Duration
	}{
		{`{"budgetMs":3000}`, false, 3 * time.Second},
		{`{"budgetMs":10}`, false, time.Second},
		{`{"budgetMs":1e12}`, false, 10 * time.Second},
		{`{"budgetMs":1000}`, true, 5 * time.Second},
		{`{}`, true, 15 * time.Second},
		{`{"budgetMs":"3000"}`, false, 5 * time.Second},
	}
	for _, each := range cases {
		d := decision{action: "pass", again: []byte(each.again)}
		if got := againBudget(d, each.paying, budgets, false); got != each.want {
			t.Errorf("againBudget(%s, paying %v) = %v, want %v", each.again, each.paying, got, each.want)
		}
	}
}

func TestKeepsTheBudgetTheSiteSetOverTheAskedOne(t *testing.T) {
	budgets := decisionBudgets{decision: 2 * time.Second, paying: 20 * time.Second}
	asking := decision{action: "pass", again: []byte(`{"budgetMs":6000}`)}

	if got := againBudget(asking, false, budgets, true); got != 2*time.Second {
		t.Errorf("decision budget %v, want the site's 2s", got)
	}
	if got := againBudget(asking, true, budgets, true); got != 20*time.Second {
		t.Errorf("paying budget %v, want the site's 20s", got)
	}
}

func TestAsksAgainOnlyWithAnObjectOnAPassWithoutPayment(t *testing.T) {
	cases := map[string]struct {
		d    decision
		want bool
	}{
		"an object": {decision{action: "pass", again: []byte(`{}`)}, true},
		"absent":    {decision{action: "pass"}, false},
		"null":      {decision{action: "pass", again: []byte(`null`)}, false},
		"true":      {decision{action: "pass", again: []byte(`true`)}, false},
		"a list":    {decision{action: "pass", again: []byte(`[]`)}, false},
		"a block":   {decision{action: "block", again: []byte(`{}`)}, false},
		"a payment": {decision{action: "pass", again: []byte(`{}`), payment: &paymentInstruction{}}, false},
	}
	for name, each := range cases {
		if got := asksAgain(each.d); got != each.want {
			t.Errorf("%s: asksAgain = %v, want %v", name, got, each.want)
		}
	}
}

func TestReadsTheErrorReasonOfARefusedCall(t *testing.T) {
	if got := errorReasonOf([]byte(`{"error":"revoked"}`)); got != "revoked" {
		t.Fatalf("reason %q", got)
	}
	if got := errorReasonOf([]byte(`<html>`)); got != "" {
		t.Fatalf("reason %q", got)
	}
}
