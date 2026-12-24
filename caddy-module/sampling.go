package dna

import (
	"math"
	"net/http"
	"strings"
	"time"
)

const sampleRateHeader = "x-d3-sample-rate"

// siteSampleRate holds a configured rate to 1/n, at most 1/1000, because the endpoint counts a call a whole number of
// times. An unusable rate sends everything: a typo must not silently drop traffic.
func siteSampleRate(configured float64) float64 {
	if !(configured > 0 && configured <= 1) {
		return 1
	}
	return 1 / math.Min(math.Round(1/configured), 1000)
}

func sampleRateFor(outcome localOutcome, siteRate float64) float64 {
	if outcome.kind == outcomeSample {
		return outcome.rate
	}
	return siteRate
}

// drawSampleRate is the rate to report for a sent request, or 0 to skip it. A paying request is never skipped (that
// serves a paid page free), nor a signed one, nor one for DNA's own endpoints.
func drawSampleRate(r *http.Request, path string, rate float64, paying bool, random func() float64) float64 {
	if paying || !mayBeSkipped(r, path, rate) {
		return 1
	}
	if random() < rate {
		return rate
	}
	return 0
}

func mayBeSkipped(r *http.Request, path string, rate float64) bool {
	return rate < 1 && !isSigned(r) && !isDNAEndpoint(path)
}

func isSigned(r *http.Request) bool {
	return len(r.Header.Values("Signature")) > 0 || len(r.Header.Values("Signature-Input")) > 0
}

func isDNAEndpoint(path string) bool {
	return strings.HasPrefix(path, "/.well-known/d3/") || path == "/.well-known/poppy.json"
}

type budgetBounds struct {
	min time.Duration
	max time.Duration
}

var (
	decisionBudgetBounds = budgetBounds{min: time.Second, max: 10 * time.Second}
	payingBudgetBounds   = budgetBounds{min: 5 * time.Second, max: 25 * time.Second}
)

type decisionBudgets struct {
	decision time.Duration
	paying   time.Duration
}

type siteBudgets struct {
	decisionBudgets
	decisionChosen bool
	payingChosen   bool
}

func budgetsUnder(site siteBudgets, p *profile) decisionBudgets {
	budgets := site.decisionBudgets
	if p == nil {
		return budgets
	}
	if !site.decisionChosen && p.budgets.decisionMs > 0 {
		budgets.decision = decisionBudgetBounds.clamp(time.Duration(p.budgets.decisionMs) * time.Millisecond)
	}
	if !site.payingChosen && p.budgets.payingMs > 0 {
		budgets.paying = payingBudgetBounds.clamp(time.Duration(p.budgets.payingMs) * time.Millisecond)
	}
	return budgets
}

func (s siteBudgets) chosenFor(paying bool) bool {
	if paying {
		return s.payingChosen
	}
	return s.decisionChosen
}

func (b budgetBounds) clamp(d time.Duration) time.Duration {
	return min(max(d, b.min), b.max)
}

func (b decisionBudgets) forRequest(paying bool) time.Duration {
	if paying {
		return b.paying
	}
	return b.decision
}
