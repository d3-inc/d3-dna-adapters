import {
  blockResponse,
  buildPaymentResponse,
  createHttpPolicyClient,
  drawSampleRate,
  edgeLogger,
  extractPayload,
  FORWARDS_ALL_SINCE,
  isHeaderStep,
  isRequiredStep,
  parsePlan,
  paymentEdgeMode,
  paymentUnavailableResponse,
  plannedRequestRelay,
  relayUnavailableResponse,
  requestPresentsPayment,
  stepUnavailableResponse,
  valuesToSend,
  withPaymentHeaders,
  type ClientDecision,
  type PaymentInstruction,
  type Plan,
  type ResponseStep,
} from '@d3-inc/d3-dna-protocol';
import type { CloudFrontRequest, CloudFrontRequestEvent, CloudFrontRequestResult, Context } from 'aws-lambda';
import { LAMBDA_EDGE_ADAPTER_NAME } from './adapter-name';
import { callBudgetMs } from './call-budget';
import { CARRY_HEADER, CARRY_MAX_LENGTH, carriedBy, createCarrySeal, type CarriedStep } from './carry';
import { CircuitBreaker, DEFAULT_CIRCUIT_BREAKER, type CircuitBreakerOptions } from './circuit-breaker';
import {
  credentialViewOf,
  isRunnableRequestStep,
  requestForOrigin,
  webRequestOf,
} from './cloudfront-request';
import { generatedResponseOf } from './cloudfront-response';
import { resolveConfig, type LambdaEdgeConfig } from './config';
import { decisionFetchFor } from './keep-alive-fetch';
import { lastResortAnswer } from './last-resort';
import { mayChangeResponseHeader } from './viewer-response';

const log = edgeLogger('lambda-edge');

/** Injectable seams so the handler runs in tests without Lambda or the network. */
export interface ViewerRequestDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  circuitBreaker?: CircuitBreakerOptions;
}

/** A header step the viewer-response function can run: CloudFront lets it change that header. */
function isRunnableResponseStep(step: ResponseStep): step is CarriedStep {
  return isHeaderStep(step) && mayChangeResponseHeader(step.name);
}

/** An answer of ours CloudFront would refuse for its size. Never the page: it may be priced. */
function answerTooLargeResponse(): Response {
  return new Response(JSON.stringify({ error: 'answer_too_large' }), {
    status: 502,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-d3-edge': 'fail-closed',
    },
  });
}

/**
 * The viewer-request function: extract → policy decision → the request passed on, or a 403, failing open by
 * default. It answers before CloudFront's cache is read, so a cached page is decided like any other.
 */
export function createViewerRequestHandler(config?: LambdaEdgeConfig, deps: ViewerRequestDeps = {}) {
  const cfg = resolveConfig(config);
  const now = deps.now ?? Date.now;
  const carrySeal = config?.viewerResponse && cfg.apiKey ? createCarrySeal(cfg.apiKey) : null;
  const breaker = new CircuitBreaker(deps.circuitBreaker ?? DEFAULT_CIRCUIT_BREAKER);

  return async function viewerRequest(
    event: CloudFrontRequestEvent,
    context?: Pick<Context, 'getRemainingTimeInMillis'>
  ): Promise<CloudFrontRequestResult> {
    const request = event.Records[0]!.cf.request;
    // Ours alone to set: the second function trusts it.
    delete request.headers[CARRY_HEADER];
    let sent: Request | undefined;
    try {
      sent = webRequestOf(request);
      return await decide(request, sent, context?.getRemainingTimeInMillis());
    } catch (err) {
      log.error('adapter failed', { err });
      return answerAdapterError(request, sent);
    }
  };

  /**
   * A throw would be CloudFront's 503 for the visitor, so an error of our own is answered as a failed call is:
   * the page with our credentials removed, a block for a site that fails closed, the 502 for a payment.
   */
  async function answerAdapterError(
    request: CloudFrontRequest,
    sent: Request | undefined
  ): Promise<CloudFrontRequestResult> {
    try {
      const view = sent ?? credentialViewOf(request);
      return await answerFailedCall(request, view, requestPresentsPayment(view));
    } catch (err) {
      log.error('adapter failed again while answering its own error', { err });
      return lastResortAnswer(request, cfg.failMode);
    }
  }

  async function decide(
    request: CloudFrontRequest,
    sent: Request,
    remainingMs: number | undefined
  ): Promise<CloudFrontRequestResult> {
    // Stripped even here: a browser holding our cookies from before DNA was
    // turned off is no reason to hand them to the site's origin.
    if (!cfg.endpoint) return requestForOrigin(request, sent, 'disabled');

    const paying = requestPresentsPayment(sent);
    const sampleRate = drawSampleRate(sent, cfg.sampleRate, paying);
    if (sampleRate === null) return requestForOrigin(request, sent, 'unsampled');

    // A paying request always takes the call: it never falls open, so skipping would refuse a payment.
    if (!paying && !breaker.allowsCall(now())) return answerFailedCall(request, sent, paying);

    const payload = await extractPayload(sent, {
      ip: request.clientIp,
      debugHeaders: cfg.debugLogRawPayload,
      ...(carrySeal === null
        ? {}
        : {
            adapterSet: FORWARDS_ALL_SINCE,
            exclude: cfg.exclude,
            sendValues: valuesToSend(cfg.sendValues, null),
          }),
    });
    payload.requestId = crypto.randomUUID();

    const client = createHttpPolicyClient(
      {
        url: cfg.endpoint,
        bearer: cfg.apiKey,
        timeoutMs: callBudgetMs(paying ? cfg.paymentTimeoutMs : cfg.timeoutMs, remainingMs),
        adapterName: LAMBDA_EDGE_ADAPTER_NAME,
        sampleRate: cfg.sampleRate < 1 ? sampleRate : undefined,
      },
      deps.fetchImpl ?? decisionFetchFor(paying)
    );

    let decision: ClientDecision;
    try {
      decision = await client.getDecision(payload);
      breaker.recordSuccess();
    } catch (err) {
      breaker.recordFailure(now());
      log.error('policy call failed', { err, paying });
      return answerFailedCall(request, sent, paying);
    }

    if (decision.action === 'block') return answerWith(blockResponse(decision, 'block'));

    // Fails closed where enforcement fails open; an adapter predating the
    // field ignores it and serves the content (ADR 0032 decision 2).
    if (decision.payment?.status !== undefined) return answerWith(paymentAnswerOf(decision.payment));

    const plan = parsePlan(decision.plan);
    if (plan === null) {
      log.warn('plan refused');
      return answerRefusedPlan(request, sent, paying, decision.payment);
    }

    return passWithPlan(request, sent, plan, decision.payment);
  }

  /** A plan this build cannot read is a failed call, whose answer still carries the receipt: the visitor may have paid. */
  async function answerRefusedPlan(
    request: CloudFrontRequest,
    sent: Request,
    paying: boolean,
    payment: PaymentInstruction | undefined
  ): Promise<CloudFrontRequestResult> {
    if (paying) return answerWith(withPaymentHeaders(paymentUnavailableResponse(), payment));

    if (cfg.failMode === 'closed') {
      return answerWith(
        withPaymentHeaders(blockResponse({ action: 'block', failOpen: false }, 'fail-closed'), payment)
      );
    }

    const passed = requestForOrigin(request, sent, 'fail-open');
    leaveCarry(passed, payment, []);
    return passed;
  }

  async function passWithPlan(
    request: CloudFrontRequest,
    sent: Request,
    plan: Plan | undefined,
    payment: PaymentInstruction | undefined
  ): Promise<CloudFrontRequestResult> {
    const steps = (plan?.response ?? []).filter(isRunnableResponseStep);
    const requestSteps = plan?.request ?? [];
    // This build relays nothing, so a relay that may not go without DNA answers as a failed one does.
    if (plannedRequestRelay(requestSteps)?.onFail === 'error') {
      return answerWith(relayUnavailableResponse(payment));
    }

    const unrun = [
      ...requestSteps.filter((step) => !isRunnableRequestStep(step)),
      ...(plan?.response ?? []).filter((step) => !isRunnableResponseStep(step)),
    ];
    if (unrun.some(isRequiredStep)) return answerWith(stepUnavailableResponse(payment));

    const passed = requestForOrigin(request, sent, 'pass', requestSteps);
    const left = leaveCarry(passed, payment, steps);
    return !left && steps.some(isRequiredStep) ? answerWith(stepUnavailableResponse(payment)) : passed;
  }

  /** Leaves what DNA wants on the response for the second function; false when something was wanted and dropped. */
  function leaveCarry(
    request: CloudFrontRequest,
    payment: PaymentInstruction | undefined,
    steps: CarriedStep[]
  ): boolean {
    const carried = carriedBy(payment, steps);
    if (carried === null) return true;

    const value = carrySeal?.seal(carried);
    if (value !== undefined && value.length <= CARRY_MAX_LENGTH) {
      request.headers[CARRY_HEADER] = [{ key: CARRY_HEADER, value }];
      return true;
    }

    log.warn('response headers dropped', { reason: value === undefined ? 'no viewer response' : 'too long' });
    // The receipt and the cookies are the visitor's; an optional step gives way to them.
    if (steps.length > 0) leaveCarry(request, payment, []);
    return false;
  }

  /** An instruction we cannot turn into a response is answered 502, never with the page: the route is priced. */
  function paymentAnswerOf(payment: PaymentInstruction): Response {
    try {
      return buildPaymentResponse(payment, paymentEdgeMode(payment.status ?? 502));
    } catch (err) {
      log.error('payment answer refused', { err, status: payment.status });
      return paymentUnavailableResponse();
    }
  }

  async function answerFailedCall(
    request: CloudFrontRequest,
    sent: Request,
    paying: boolean
  ): Promise<CloudFrontRequestResult> {
    // A paying request never falls open: the page is priced and the charge may
    // already have landed, so the answer is the same 502 the worker gives (ADR 0044).
    if (paying) return answerWith(paymentUnavailableResponse());

    // Enforcement failure must never take the site down (§8), unless opted into fail-closed.
    if (cfg.failMode === 'closed') {
      return answerWith(blockResponse({ action: 'block', failOpen: false }, 'fail-closed'));
    }

    // Stripped here too: an endpoint we could not reach is no reason to hand
    // the origin a credential.
    return requestForOrigin(request, sent, 'fail-open');
  }

  async function answerWith(answer: Response): Promise<CloudFrontRequestResult> {
    const generated = await generatedResponseOf(answer);
    if (generated !== null) return generated;

    log.error('answer over the generated response limit', { status: answer.status });
    return generatedResponseOf(answerTooLargeResponse());
  }
}
