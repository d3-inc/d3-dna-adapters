package dna

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
	"go.uber.org/zap"
)

const acmeChallengePrefix = "/.well-known/acme-challenge/"

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler) error {
	target := targetOf(r)
	if !h.on {
		return forwardToOrigin(w, r, next, modeDisabled, nil)
	}
	if isCertificateChallenge(target) {
		return forwardToOrigin(w, r, next, modePass, nil)
	}

	host := strings.ToLower(r.Host)
	now := h.now()
	held := h.profiles.current(host, now)
	facts := factsOf(r, target, h.exclude)
	local := outcomeOf(held, facts, h.switches)
	rate := sampleRateFor(local, h.sampleRate)
	samplingPath := samplingPathOf(target, facts)
	mayTakeNoCall := local.kind == outcomeBlock || mayBeSkipped(r, samplingPath, rate)
	refresh := mayTakeNoCall && h.profiles.claimRefresh(host, now)
	if local.kind == outcomeBlock && !refresh {
		return answerLocalBlock(w, local)
	}

	paying := presentsPayment(r.Header, target.rawQuery) || presentsProfileCredential(held, facts)
	if refresh {
		rate = 1
	}
	drawn := drawSampleRate(r, samplingPath, rate, paying, h.random)
	if drawn == 0 {
		return forwardToOrigin(w, r, next, modeUnsampled, nil)
	}

	body := bufferBody(w, r, h.bodyWait)
	call := decisionCall{
		handler: h, request: r, target: target, facts: facts, body: body, host: host, paying: paying,
		budgets: budgetsUnder(h.budgets, held), requestID: newRequestID(),
		sampleRate: h.reportedSampleRate(rate, drawn),
	}
	answer, err := call.decideAllowingOneAgain(held)
	if err != nil {
		h.logFailedCall(err, call.paying)
		if refresh && local.kind == outcomeBlock {
			return answerLocalBlock(w, local)
		}
		// The once-a-minute call is no failure of a request sampling would have let through uncalled.
		return h.answerFailedCall(w, r, next, call.paying, h.failClosed && !refresh)
	}

	switch {
	case answer.action == "block":
		writeBlock(w, blockBodyOf(answer), modeBlock)
		return nil
	case answer.payment != nil && answer.payment.hasStatus:
		writePaymentAnswer(w, answer.payment)
		return nil
	}
	return forwardToOrigin(w, r, next, modePass, receiptHeaders(answer.payment))
}

// isCertificateChallenge reads the canonical path, so `/.well-known/acme-challenge/../../paid` is no challenge.
func isCertificateChallenge(target requestTarget) bool {
	path, ok := canonicalLocalPath(target.escapedPath)
	return ok && strings.HasPrefix(path, acmeChallengePrefix)
}

func samplingPathOf(target requestTarget, facts requestFacts) string {
	if facts.hasLocalPath {
		return facts.path
	}
	return target.escapedPath
}

// reportedSampleRate is the rate a call states, or "" on a site that does not sample, which the endpoint reads as 1.
func (h *Handler) reportedSampleRate(rate, drawn float64) string {
	if h.sampleRate >= 1 && rate >= 1 {
		return ""
	}
	return formatSampleRate(drawn)
}

// answerLocalBlock is also the answer when the host's once-a-minute call stood in for the block and failed: a failed
// call must not open a path the held profile blocks.
func answerLocalBlock(w http.ResponseWriter, local localOutcome) error {
	writeBlock(w, blockBody{RuleID: local.ruleID}, modeLocalBlock)
	return nil
}

func (h *Handler) answerFailedCall(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler, paying, failClosed bool) error {
	switch {
	case paying:
		writePaymentUnavailable(w)
		return nil
	case failClosed:
		writeBlock(w, blockBody{}, modeFailClosed)
		return nil
	}
	return forwardToOrigin(w, r, next, modeFailOpen, nil)
}

func (h *Handler) logFailedCall(err error, paying bool) {
	var refused errorStatus
	if errors.As(err, &refused) && (refused.status == http.StatusUnauthorized || refused.status == http.StatusForbidden) {
		h.logger.Error("dna decision call refused: check api_key and the key's status",
			zap.Int("status", refused.status), zap.String("reason", refused.reason))
		return
	}
	h.logger.Error("dna decision call failed", zap.Error(err), zap.Bool("paying", paying))
}

func forwardToOrigin(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler, mode string, decorate func(http.Header)) error {
	tagged := newTaggedWriter(w, mode, decorate)
	err := next.ServeHTTP(tagged, stripForOrigin(r))
	// Caddy writes its error page, or its empty 200, to the writer below this one.
	tagged.decorateOnce()
	return err
}

type decisionCall struct {
	handler    *Handler
	request    *http.Request
	target     requestTarget
	facts      requestFacts
	body       requestBody
	host       string
	paying     bool
	budgets    decisionBudgets
	requestID  string
	sampleRate string
}

// decideAllowingOneAgain treats a second `again` in a row as a failed call, never a loop. A credential the
// profile the first answer carried names makes the request paying from there on.
func (c *decisionCall) decideAllowingOneAgain(held *profile) (decision, error) {
	store := c.handler.profiles
	store.noteCall(c.host, c.handler.now())
	answer, err := c.send(held, c.budgets.forRequest(c.paying), againAsked{})
	if err != nil {
		return decision{}, err
	}

	if asksAgain(answer) {
		c.takeProfile(answer)
		held = store.current(c.host, c.handler.now())
		c.paying = c.paying || presentsProfileCredential(held, c.facts)
		c.budgets = budgetsUnder(c.handler.budgets, held)
		budget := againBudget(answer, c.paying, c.budgets, c.handler.budgets.chosenFor(c.paying))
		answer, err = c.send(held, budget, againAsked{
			again: true, body: againAsksFor(answer, "body"), values: againAsksForValues(answer),
		})
		if err != nil {
			return decision{}, err
		}
		if asksAgain(answer) {
			return decision{}, errRepeatedAgain
		}
	}
	c.takeProfile(answer)
	return answer, nil
}

// againAsked is what one second call adds to the first; its zero value is a first call.
type againAsked struct {
	again  bool
	body   bool
	values namesLists
}

func (c decisionCall) send(held *profile, budget time.Duration, asked againAsked) (decision, error) {
	payload := buildPayload(payloadInput{
		request: c.request, target: c.target, host: c.host, body: c.body, exclude: c.handler.exclude,
		send:     valuesToSend(c.handler.sendValues, held, asked.values),
		again:    asked.again,
		bodySent: bodyField(c.body, asked.body || profileAsksForBody(held, c.facts), c.handler.sendBody), profile: held, requestID: c.requestID, now: c.handler.now(),
	})
	return c.handler.client.decide(c.request.Context(), payload, budget, c.sampleRate)
}

func (c decisionCall) takeProfile(answer decision) {
	if c.handler.profiles.takeFromDecision(c.host, answer.profile, c.handler.now()) == profileRefused {
		c.handler.logger.Warn("dna profile refused: this build cannot read all of it", zap.String("host", c.host))
	}
}
