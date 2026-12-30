package dna

import (
	"regexp"
	"time"
)

const (
	relayMinBudgetMs   = 1_000
	relayMaxBudgetMs   = 60_000
	relayDefaultBudget = 30 * time.Second

	relayFailsWithError = "error"
	relayFailsToOrigin  = "origin"
	relayCarriesAll     = "all"
)

var relayServiceName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)

// relayTarget names a DNA service, never an address, and what to do when it does not answer.
type relayTarget struct {
	to     string
	budget time.Duration
	onFail string
	carry  string
}

func parseRelayTarget(raw map[string]any) (relayTarget, bool) {
	target := relayTarget{budget: relayDefaultBudget}
	var ok bool
	if target.to, ok = raw["to"].(string); !ok || !relayServiceName.MatchString(target.to) {
		return relayTarget{}, false
	}
	if rawBudget, present := raw["budgetMs"]; present {
		budgetMs, ok := isWholeNumber(rawBudget, relayMinBudgetMs, relayMaxBudgetMs)
		if !ok {
			return relayTarget{}, false
		}
		target.budget = time.Duration(budgetMs) * time.Millisecond
	}
	if rawOnFail, present := raw["onFail"]; present {
		if target.onFail, _ = rawOnFail.(string); target.onFail != relayFailsWithError && target.onFail != relayFailsToOrigin {
			return relayTarget{}, false
		}
	}
	if rawCarry, present := raw["carry"]; present {
		if target.carry, _ = rawCarry.(string); target.carry != relayCarriesAll {
			return relayTarget{}, false
		}
	}
	return target, true
}
