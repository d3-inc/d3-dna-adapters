import {
  againBudgetMs,
  applyRequestSteps,
  canFallBackToOrigin,
  decideAllowingOneAgain,
  parsePlan,
  presentsProfileCredential,
  relayEndpoint,
  relayForHost,
  RELAY_BUDGET_MS,
  relayUnavailableResponse,
  stepUnavailableResponse,
  plannedRequestRelay,
  withStepOutcome,
  uniformResults,
  buildPaymentResponse,
  builtAnswerOf,
  createHttpPolicyClient,
  decisionBudgets,
  drawSampleRate,
  edgeLogger,
  extractPayload,
  FORWARDS_ALL_SINCE,
  localBlockResponse,
  ProfileStore,
  takeLocalTurn,
  requestFacts,
  sampleRateFor,
  requestPresentsPayment,
  pathOf,
  paymentEdgeMode,
  sendReport,
  isSiteMcpOrigin,
  serveSiteMcp,
  SITE_MCP_PATH,
  siteMcpRelay,
  stripPaymentHeaders,
  withPaymentHeaders,
  type BuiltAnswer,
  type ClientDecision,
  type EdgeMode,
  type Profile,
  type RelayTarget,
  type RequestStep,
  type StepResult,
} from '@d3-inc/d3-dna-protocol';
import { MIDDLEWARE_ADAPTER_NAME } from './adapter-name';
import {
  ipAddress as vercelIpAddress,
  next as vercelNext,
  rewrite as vercelRewrite,
  waitUntil as vercelWaitUntil,
} from '@vercel/functions';
import { blockResponse, networkFactsFromVercel, paymentUnavailableResponse } from './answers';
import { resolveConfig, type D3MiddlewareConfig } from './env';

const log = edgeLogger('vercel-middleware');

// Leaves time to respond before Edge middleware's 25s deadline.
const MIDDLEWARE_DEADLINE_MS = 23_000;

/** The second of two decision calls gets only what is left, so the platform never kills the middleware first. */
function msLeftBeforeDeadline(startedAt: number, now = Date.now()): number {
  return Math.max(MIDDLEWARE_DEADLINE_MS - (now - startedAt), 1);
}

/** A relay's budget, cut to what is left before the platform deadline. */
function withinDeadline(target: RelayTarget, startedAt: number): RelayTarget {
  return {
    ...target,
    budgetMs: Math.min(target.budgetMs ?? RELAY_BUDGET_MS.default, msLeftBeforeDeadline(startedAt)),
  };
}

type ContinueInit = { headers?: HeadersInit; request?: { headers?: Headers } };
type NextFn = (init?: ContinueInit) => Response;
type RewriteFn = (destination: string, init?: ContinueInit) => Response;
type IpFn = (request: Request) => string | undefined;
type WaitUntilFn = (promise: Promise<unknown>) => void;

/** Injectable seams so the middleware runs in tests without the Vercel runtime or network. */
export interface MiddlewareDeps {
  fetchImpl?: typeof fetch;
  next?: NextFn;
  rewrite?: RewriteFn;
  ipAddress?: IpFn;
  waitUntil?: WaitUntilFn;
}

/**
 * Vercel Routing Middleware enforcing D3 bot-auth: extract → policy worker →
 * `next()` (pass) or 403 (block), failing open by default. Unlike the Cloudflare
 * inner worker it sits natively in the request path: no origin forwarding, `next()`
 * continues to the site.
 */
export function createD3Middleware(config?: D3MiddlewareConfig, deps: MiddlewareDeps = {}) {
  const cfg = resolveConfig(config);
  const relay = siteMcpRelay(cfg);
  const nextFn: NextFn = deps.next ?? ((init) => vercelNext(init));
  const rewriteFn: RewriteFn = deps.rewrite ?? ((destination, init) => vercelRewrite(destination, init));
  const ipFn: IpFn = deps.ipAddress ?? ((request) => vercelIpAddress(request));
  const waitUntilFn: WaitUntilFn = deps.waitUntil ?? ((promise) => vercelWaitUntil(promise));
  // `next()` never sees the origin's answer, so standing steps are not this build's to run.
  const profiles = new ProfileStore({ standing: false });

  return async function d3Middleware(request: Request): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);
    if (url.pathname === SITE_MCP_PATH) {
      return serveSiteMcp(request, url, relay, {
        ipHeader: 'x-real-ip',
        ip: ipFn(request),
        fetchImpl: deps.fetchImpl,
        timeoutMs: MIDDLEWARE_DEADLINE_MS,
      });
    }

    // Stripped even here: a browser holding our cookies from before DNA was
    // turned off is no reason to hand them to the site's origin.
    if (!cfg.endpoint) return continueStripped(request, 'disabled');

    const endpoint = cfg.endpoint;
    const host = new URL(request.url).host;
    const profile = profiles.current(host, Date.now());
    const facts = requestFacts(request, cfg.exclude);
    const relayAt = cfg.apiKey
      ? relayEndpoint(endpoint, cfg.apiKey, cfg.exclude, cfg.relay, cfg.relayCarry)
      : null;
    const { outcome: local, refresh } = takeLocalTurn({
      profiles,
      host,
      profile,
      facts,
      settings: cfg,
      relays: relayAt !== null,
      now: Date.now(),
    });
    if (local.kind === 'block' && !refresh) {
      return localBlockResponse(local.ruleId);
    }

    const hostRelay = { at: relayAt, profiles, host, ip: ipFn(request), fetchImpl: deps.fetchImpl };
    // Sends `toRelay` to DNA instead of the site, or answers with `fallBack` when DNA does not serve it.
    const relayInstead = async (
      toRelay: Request,
      target: RelayTarget,
      fallBack: () => Response
    ): Promise<{ served: Response } | { fallback: Response }> => {
      const outcome = await relayForHost(toRelay, withinDeadline(target, startedAt), hostRelay);
      if (outcome.kind === 'served') return { served: outcome.response };

      log.warn('relay not served', { host, to: target.to, outcome: outcome.kind });
      return { fallback: fallBack() };
    };

    const serveLocalRelay = async (target: RelayTarget): Promise<Response> => {
      const relayed = await relayInstead(request, target, () =>
        canFallBackToOrigin(request, target)
          ? continueStripped(request, 'fail-open')
          : relayUnavailableResponse()
      );
      return 'served' in relayed ? relayed.served : relayed.fallback;
    };

    if (local.kind === 'relay' && !refresh) return serveLocalRelay(local.target);

    let paying = requestPresentsPayment(request) || presentsProfileCredential(profile, facts);
    const rate = refresh ? 1 : sampleRateFor(local, cfg.sampleRate);
    const sampleRate = drawSampleRate(request, rate, paying);
    if (sampleRate === null) return continueStripped(request, 'unsampled');

    const budgets = decisionBudgets(cfg, profile);
    const clientWithin = (timeoutMs: number) =>
      createHttpPolicyClient(
        {
          url: endpoint,
          bearer: cfg.apiKey,
          timeoutMs,
          adapterName: MIDDLEWARE_ADAPTER_NAME,
          sampleRate: cfg.sampleRate < 1 || rate < 1 ? sampleRate : undefined,
        },
        deps.fetchImpl
      );
    const client = clientWithin(
      Math.min(paying ? budgets.paymentTimeoutMs : budgets.timeoutMs, msLeftBeforeDeadline(startedAt))
    );
    const requestId = crypto.randomUUID();
    const extractUnder = async (held: Profile | null) => {
      const extracted = await extractPayload(request, {
        ip: ipFn(request),
        network: networkFactsFromVercel(request),
        debugHeaders: cfg.debugLogRawPayload,
        // `next()` cannot replace the body nor see the origin's answer, so the MCP carriage is
        // `withD3Mcp`'s on its own route; the forwarding is this one's.
        adapterSet: FORWARDS_ALL_SINCE,
        exclude: cfg.exclude,
        lift: held?.lift,
      });
      if (relay && isSiteMcpOrigin(url)) extracted.supportsSiteMcp = true;
      extracted.requestId = requestId;
      if (held) extracted.profileId = held.id;

      return extracted;
    };

    const payload = await extractUnder(profile);

    // `next()` is a routing continuation, not a proxy: the origin response is
    // never observable, so pass/fail-open reports carry no status or size.
    const reportOutcome = (
      mode: EdgeMode,
      response: Response,
      extra: { status?: number; answer?: Promise<BuiltAnswer | undefined>; steps?: StepResult[] } = {}
    ): Response => {
      waitUntilFn(
        Promise.resolve(extra.answer).then((answer) =>
          sendReport(
            {
              requestId,
              ts: Date.now(),
              host: payload.host,
              path: pathOf(payload.url),
              method: payload.method,
              mode,
              status: extra.status,
              answer,
              ...(extra.steps === undefined ? {} : { steps: extra.steps }),
            },
            { url: endpoint, bearer: cfg.apiKey },
            deps.fetchImpl
          )
        )
      );
      return response;
    };

    // The middleware's own answer goes into the report whole; losing it loses the answer, not the report.
    const reportBuilt = (mode: EdgeMode, response: Response, steps?: StepResult[]): Response =>
      reportOutcome(mode, response, {
        status: response.status,
        answer: builtAnswerOf(response).catch(() => undefined),
        steps,
      });

    const answerFailedCall = async (): Promise<Response> => {
      // The host's once-a-minute call failed, so the rule it stood in for answers.
      if (refresh && local.kind === 'block') return localBlockResponse(local.ruleId);

      if (refresh && local.kind === 'relay') return serveLocalRelay(local.target);

      // A paying request never falls open: the page is priced and the charge may
      // already have landed, so the answer is the same 502 the worker gives (ADR 0044).
      if (paying) return reportBuilt('fail-closed', paymentUnavailableResponse());

      // Enforcement failure must never take the site down (§8), unless opted into fail-closed.
      if (cfg.failMode === 'closed') {
        return reportBuilt('fail-closed', blockResponse({ action: 'block', failOpen: false }, 'fail-closed'));
      }

      // Stripped here too: an endpoint we could not reach is no reason to hand
      // the origin a credential, or put a browser-check answer in its access log.
      return reportOutcome('fail-open', continueStripped(request, 'fail-open'));
    };

    profiles.noteCall(host, Date.now());
    let decision: ClientDecision;
    try {
      const first = await client.getDecision(payload);
      decision = await decideAllowingOneAgain(first, async () => {
        profiles.takeFromDecision(host, first.profile, Date.now());
        const held = profiles.current(host, Date.now());
        paying ||= presentsProfileCredential(held, facts);
        const asked = againBudgetMs(first, paying, decisionBudgets(cfg, held), cfg.chosenBySite);
        return clientWithin(Math.min(asked, msLeftBeforeDeadline(startedAt))).getDecision(
          await extractUnder(held)
        );
      });
    } catch (err) {
      log.error('policy call failed', { err, paying });
      return answerFailedCall();
    }

    if (profiles.takeFromDecision(host, decision.profile, Date.now()) === 'refused') {
      log.warn('profile refused', { host });
    }

    if (decision.action === 'block') return reportBuilt('block', blockResponse(decision, 'block'));

    // Fails closed where enforcement fails open; an adapter predating the
    // field ignores it and serves the content (ADR 0032 decision 2).
    if (decision.payment?.status !== undefined) {
      const mode = paymentEdgeMode(decision.payment.status);
      return reportBuilt(mode, buildPaymentResponse(decision.payment, mode));
    }

    // A plan this build cannot read may hold a `must` step, so it is answered as a call that failed.
    const plan = parsePlan(decision.plan);
    if (plan === null) {
      log.warn('plan refused', { host });
      return answerFailedCall();
    }

    // `next()` never sees the origin's response, so a response step cannot run here.
    if (plan?.response.some((step) => step.must)) {
      const unrun = plan.report
        ? [
            ...uniformResults('request', plan.request.length, 'skipped'),
            ...uniformResults('response', plan.response.length, 'unsupported'),
          ]
        : undefined;
      return reportBuilt('fail-closed', stepUnavailableResponse(), unrun);
    }

    const requestSteps = plan?.request ?? [];
    const responseSteps = plan?.response ?? [];
    const reported = (results: StepResult[]) => (plan?.report ? results : undefined);
    const requestRelay = plannedRequestRelay(requestSteps);
    let requestResults = uniformResults('request', requestSteps.length, 'applied');
    if (requestRelay) {
      const relayOutcome = (outcome: StepResult['outcome']) => [
        ...withStepOutcome(requestResults, requestRelay.index, outcome),
        ...uniformResults('response', responseSteps.length, 'skipped'),
      ];
      if (relayAt === null) {
        if (requestRelay.must) {
          return reportBuilt('fail-closed', stepUnavailableResponse(), reported(relayOutcome('unsupported')));
        }

        requestResults = withStepOutcome(requestResults, requestRelay.index, 'unsupported');
      } else {
        // DNA reads our credentials, so a relay gets the request as the visitor sent it, with the plan's steps applied.
        const toDna = applyRequestSteps(request, requestSteps).request;
        const relayed = await relayInstead(toDna, requestRelay, () => {
          const failed = reported(relayOutcome('failed'));
          if (requestRelay.must) return reportBuilt('fail-closed', stepUnavailableResponse(), failed);

          if (!canFallBackToOrigin(toDna, requestRelay)) {
            return reportBuilt('fail-closed', relayUnavailableResponse(), failed);
          }

          const toOrigin = continueStripped(request, 'fail-open', requestSteps);
          return reportOutcome('fail-open', withPaymentHeaders(toOrigin, decision.payment), {
            steps: failed,
          });
        });
        if ('fallback' in relayed) return relayed.fallback;

        const served = withPaymentHeaders(relayed.served, decision.payment);
        return reportOutcome('relay', served, {
          status: served.status,
          steps: reported(relayOutcome('applied')),
        });
      }
    }

    const steps = reported([
      ...requestResults,
      ...uniformResults('response', responseSteps.length, 'unsupported'),
    ]);
    return reportOutcome(
      'pass',
      withPaymentHeaders(continueStripped(request, 'pass', plan?.request), decision.payment),
      { steps }
    );
  };

  // Unconditional, unlike the budget: `requestPresentsPayment` is false for an
  // oversized value, and that value must still not reach the origin.
  function continueStripped(request: Request, mode: string, steps: readonly RequestStep[] = []): Response {
    const clean = applyRequestSteps(stripPaymentHeaders(request), steps).request;
    const init = { headers: { 'x-d3-edge': mode }, request: { headers: clean.headers } };
    // A redeemed handoff rides the query string, and `next()` cannot drop it: only a
    // rewrite changes the URL the site is served on.
    return clean.url === request.url ? nextFn(init) : rewriteFn(clean.url, init);
  }
}
