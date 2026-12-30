package dna

import (
	"context"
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
		return forwardToOrigin(w, r, next, originPass{mode: modeDisabled})
	}
	if isCertificateChallenge(target) {
		return forwardToOrigin(w, r, next, originPass{mode: modePass})
	}

	host := strings.ToLower(r.Host)
	now := h.now()
	held := h.profiles.current(host, now)
	facts := factsOf(r, target, h.exclude)
	local := outcomeOf(held, facts, h.switchesFor(host, now))
	rate := sampleRateFor(local, h.sampleRate)
	samplingPath := samplingPathOf(target, facts)
	mayTakeNoCall := local.answersAlone() || mayBeSkipped(r, samplingPath, rate)
	refresh := mayTakeNoCall && h.profiles.claimRefresh(host, now)
	visitor := relayedRequest{
		method: r.Method, host: host, requestURI: target.requestURI, ip: connectionIP(r), header: r.Header,
	}
	answerLocally := func(receipt headerEdit) error {
		if local.kind == outcomeBlock {
			writeBlock(w, blockBody{RuleID: local.ruleID}, modeLocalBlock, receipt)
			return nil
		}
		return h.relayOrElse(w, r, next, visitor, local.relay, originPass{mode: modeFailOpen, receipt: receipt})
	}
	if local.answersAlone() && !refresh {
		return answerLocally(nil)
	}

	paying := presentsPayment(r.Header, target.rawQuery) || presentsProfileCredential(held, facts)
	if refresh {
		rate = 1
	}
	drawn := drawSampleRate(r, samplingPath, rate, paying, h.random)
	if drawn == 0 {
		return forwardToOrigin(w, r, next, originPass{mode: modeUnsampled})
	}

	body := bufferBody(w, r, h.bodyWait)
	call := decisionCall{
		handler: h, request: r, target: target, facts: facts, body: body, host: host, paying: paying,
		budgets: budgetsUnder(h.budgets, held), requestID: newRequestID(),
		sampleRate: h.reportedSampleRate(rate, drawn),
	}
	answerFailedCall := func(receipt headerEdit) error {
		// The call stood in for the rule, so the rule answers: a failed call must not open a path the held profile blocks.
		if refresh && local.answersAlone() {
			return answerLocally(receipt)
		}
		// The once-a-minute call is no failure of a request sampling would have let through uncalled.
		return h.answerFailedCall(w, r, next, call.paying, h.failClosed && !refresh, receipt)
	}
	answer, err := call.decideAllowingOneAgain(held)
	if err != nil {
		h.logFailedCall(err, call.paying)
		return answerFailedCall(nil)
	}

	switch {
	case answer.action == "block":
		writeBlock(w, blockBodyOf(answer), modeBlock, nil)
		return nil
	case answer.payment != nil && answer.payment.hasStatus:
		writePaymentAnswer(w, answer.payment)
		return nil
	}

	receipt := receiptHeaders(answer.payment)
	planned, ok := parsePlan(answer.plan)
	if !ok {
		h.logger.Warn("dna plan refused: this build cannot read its shape", zap.String("host", host))
		call.paying = call.paying || presentsProfileCredential(h.profiles.current(host, now), facts)
		return answerFailedCall(receipt)
	}
	if planned.needsAMissingStep() {
		writeUnavailable(w, errorStepUnavailable, receipt)
		return nil
	}

	pass := originPass{mode: modePass, receipt: receipt, requestSteps: planned.request, steps: planned.response}
	relay, relays := planned.requestRelay()
	switch {
	case relays && h.relay != nil:
		pass.mode = modeFailOpen
		return h.relayOrElse(w, r, next, visitor.afterSteps(planned.request), relay, pass)
	case relays && relay.onFail == relayFailsWithError:
		writeUnavailable(w, errorRelayUnavailable, receipt)
		return nil
	}
	return forwardToOrigin(w, r, next, pass)
}

// switchesFor skips the relay rules of a host whose last relay failed, as when the site switches relay off.
func (h *Handler) switchesFor(host string, now time.Time) localRuleSwitches {
	switches := h.switches
	switches.relays = h.relay != nil && !h.profiles.relaysPaused(host, now)
	return switches
}

// relayOrElse serves DNA's answer, or what the relay says to serve when it fails: the origin, or a 502.
func (h *Handler) relayOrElse(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler, visitor relayedRequest, target relayTarget, fallback originPass) error {
	switch {
	case h.serveByRelay(w, r, visitor, target, fallback.receipt):
		return nil
	case mayServeOriginInstead(r.Method, target):
		return forwardToOrigin(w, r, next, fallback)
	}
	writeUnavailable(w, errorRelayUnavailable, fallback.receipt)
	return nil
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

func (h *Handler) answerFailedCall(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler, paying, failClosed bool, receipt headerEdit) error {
	switch {
	case paying:
		writeUnavailable(w, errorPaymentUnavailable, receipt)
		return nil
	case failClosed:
		writeBlock(w, blockBody{}, modeFailClosed, receipt)
		return nil
	}
	return forwardToOrigin(w, r, next, originPass{mode: modeFailOpen, receipt: receipt})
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

// originPass is what a request that goes to the origin takes with it; the zero receipt and steps change nothing.
type originPass struct {
	mode         string
	receipt      headerEdit
	requestSteps []planStep
	steps        []planStep
}

func forwardToOrigin(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler, pass originPass) error {
	tagged := newTaggedWriter(w, r, pass)
	r = applyRequestSteps(stripForOrigin(r), pass.requestSteps)
	if editsPage(pass.steps) {
		r.Header.Set("Accept-Encoding", "identity")
	}
	if len(pass.steps) > 0 {
		var ctx context.Context
		ctx, tagged.stopOrigin = context.WithCancel(r.Context())
		defer tagged.stopOrigin()
		defer tagged.endRefusedAnswer()
		r = r.WithContext(ctx)
	}
	return tagged.finish(next.ServeHTTP(tagged, r))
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
