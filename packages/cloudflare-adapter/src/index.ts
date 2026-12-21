import {
  ADAPTER_SET,
  againBudgetMs,
  applyRequestSteps,
  applyResponseSteps,
  blockResponse,
  buildPaymentResponse,
  canFallBackToOrigin,
  builtAnswerOf,
  configureEdgeLogging,
  createHttpPolicyClient,
  decideAllowingOneAgain,
  decisionBudgets,
  drawSampleRate,
  edgeLogger,
  edgeRequestPresentsPayment,
  extractEdgeRequest,
  McpKeyArgumentMemory,
  mcpOriginRequest,
  isSwitchedOff,
  localBlockResponse,
  ProfileStore,
  takeLocalTurn,
  mustStepFailed,
  readAdapterSettings,
  relayEndpoint,
  relayForHost,
  relayUnavailableResponse,
  responseRelayOf,
  requestFacts,
  sampleRateFor,
  pathOf,
  paymentEdgeMode,
  parsePlan,
  paymentUnavailableResponse,
  presentsProfileCredential,
  sendReport,
  isSiteMcpOrigin,
  serveSiteMcp,
  SITE_MCP_PATH,
  siteMcpRelay,
  plannedRequestRelay,
  standingStepsFor,
  stepUnavailableResponse,
  uniformResults,
  withStepOutcome,
  stripPaymentHeaders,
  unreadableCallResponse,
  withEdgeHeader,
  withMcpResult,
  withPaymentHeaders,
  type BuiltAnswer,
  type ClientDecision,
  type AdapterSettingName,
  type AdapterSettings,
  type EdgeMode,
  type Profile,
  type RelayTarget,
  type StepResult,
} from '@d3-inc/d3-dna-protocol';
import { insertHtmlWithRewriter } from './edit-html';
import { ADAPTER_NAME } from './adapter-name';
import type { Env } from './env';
import { handshakeFromTlsClientAuth } from './handshake';
import { networkFactsFromCf } from './network-facts';

export type { Env } from './env';

configureEdgeLogging();
const log = edgeLogger('cloudflare-adapter');

const keyArgument = new McpKeyArgumentMemory();

const profiles = new ProfileStore();

type FetchHandler<E extends Env> = NonNullable<ExportedHandler<E>['fetch']>;

type OriginFetch<E extends Env> = (request: Request, env: E, ctx: ExecutionContext) => Promise<Response>;

/**
 * Enforcement flow shared by both deployment shapes (design doc §4.3):
 * extract → PolicyClient → enforce. Stateless; only how pass-traffic
 * reaches the origin differs.
 */
function createEnforcedFetch<E extends Env>(originFetch: OriginFetch<E>): FetchHandler<E> {
  return async (request: Request, env: E, ctx: ExecutionContext): Promise<Response> => {
    const settings = readAdapterSettings((name) => envSetting(env, name));
    const url = new URL(request.url);
    let supportsSiteMcp = false;
    if (!env.POLICY_WORKER) {
      const relay = siteMcpRelay(settings);
      // Reserve this path even when DNA is off so payment handoffs never reach the origin.
      if (url.pathname === SITE_MCP_PATH) {
        return serveSiteMcp(request, url, relay, {
          ipHeader: 'cf-connecting-ip',
          ip: request.headers.get('cf-connecting-ip') ?? undefined,
        });
      }

      supportsSiteMcp = relay !== null && isSiteMcpOrigin(url);
    }

    const policy = policyTransport(env, settings);
    // Stripped even here: a browser holding our cookies from before DNA was
    // turned off is no reason to hand them to the site's origin.
    if (!policy) {
      const response = await originFetch(stripPaymentHeaders(request), env, ctx);
      return withEdgeHeader(response, 'disabled');
    }

    // Never a decision: Shopify and Vercel renew certificates over this path, and
    // a block here is a certificate that silently expires.
    if (isAcmeChallenge(request)) {
      const response = await originFetch(stripPaymentHeaders(request), env, ctx);
      return withEdgeHeader(response, 'pass');
    }

    const host = url.host;
    const profile = profiles.current(host, Date.now());
    const facts = requestFacts(request, settings.exclude);
    const relayAt = relayEndpoint(
      policy.url,
      policy.bearer,
      settings.exclude,
      settings.relay,
      settings.relayCarry
    );
    const { outcome: local, refresh } = takeLocalTurn({
      profiles,
      host,
      profile,
      facts,
      settings,
      relays: relayAt !== null,
      now: Date.now(),
    });
    if (local.kind === 'block' && !refresh) {
      return localBlockResponse(local.ruleId);
    }

    const hostRelay = {
      at: relayAt,
      profiles,
      host,
      ip: request.headers.get('cf-connecting-ip') ?? undefined,
      fetchImpl: policy.fetch,
    };
    // Sends `toRelay` to DNA instead of the origin, or answers with `fallBack` when DNA does not serve it.
    const relayInstead = async (
      toRelay: Request,
      target: RelayTarget,
      fallBack: () => Promise<Response>
    ): Promise<{ served: Response } | { fallback: Response }> => {
      const outcome = await relayForHost(toRelay, target, hostRelay);
      if (outcome.kind === 'served') return { served: outcome.response };

      log.warn('relay not served', { host, to: target.to, outcome: outcome.kind });
      return { fallback: await fallBack() };
    };

    // The profile's standing steps run on every answer from the origin, called or not, unless a plan turns them off.
    const standing = standingStepsFor(profile, facts);
    const stepPowers = { method: request.method, decoded: true, insertHtml: insertHtmlWithRewriter };
    // Null when a `must` standing step could not run or apply: the answer is then a 502, never the origin's.
    const runStanding = async (response: Response): Promise<Response | null> => {
      if (standing.length === 0) return response;

      const edited = await applyResponseSteps(response, standing, stepPowers);
      if (!mustStepFailed(standing, edited.results)) return edited.response;

      void edited.response.body?.cancel().catch(() => undefined);
      return null;
    };

    const withStanding = async (response: Response, mode: 'fail-open' | 'unsampled'): Promise<Response> => {
      const edited = await runStanding(response);

      return edited === null ? stepUnavailableResponse() : withEdgeHeader(edited, mode);
    };

    const serveLocalRelay = async (target: RelayTarget): Promise<Response> => {
      const relayed = await relayInstead(request, target, async () =>
        canFallBackToOrigin(request, target)
          ? withStanding(await originFetch(stripPaymentHeaders(request), env, ctx), 'fail-open')
          : relayUnavailableResponse()
      );
      return 'served' in relayed ? relayed.served : relayed.fallback;
    };

    if (local.kind === 'relay' && !refresh) return serveLocalRelay(local.target);

    // Cloudflare-specific, so core stays platform-free: the client IP comes from
    // cf-connecting-ip, and the client certificate and connection facts from the
    // handshake this zone terminated (never from a header — see ExtractOptions).
    const cf = (request as Request<unknown, IncomingRequestCfProperties>).cf;
    const extractUnder = async (held: Profile | null) => {
      const extracted = await extractEdgeRequest(request, {
        ip: request.headers.get('cf-connecting-ip') ?? undefined,
        handshake: handshakeFromTlsClientAuth(cf?.tlsClientAuth),
        network: networkFactsFromCf(cf),
        debugHeaders: settings.debugLogRawPayload,
        // This adapter honours every revision: the forwarding, the MCP lift, strip and answer.
        adapterSet: ADAPTER_SET,
        exclude: settings.exclude,
        lift: held?.lift,
      });
      if (supportsSiteMcp) extracted.payload.supportsSiteMcp = true;

      if (held) extracted.payload.profileId = held.id;

      return extracted;
    };

    const { payload, mcp } = await extractUnder(profile);

    // Presence of a credential is all the adapter needs to tell the two budgets
    // apart, and it never decodes one (ADR 0032 decision 1); one lifted from an
    // MCP call's body counts when the payload carries it.
    let paying = edgeRequestPresentsPayment(request, payload) || presentsProfileCredential(profile, facts);
    const rate = refresh ? 1 : sampleRateFor(local, settings.sampleRate);
    const sampleRate = drawSampleRate(request, rate, paying);
    const budgets = decisionBudgets(settings, profile);
    const clientWithin = (timeoutMs: number) =>
      createHttpPolicyClient(
        {
          url: policy.url,
          bearer: policy.bearer,
          timeoutMs,
          adapterName: ADAPTER_NAME,
          sampleRate: (settings.sampleRate < 1 || rate < 1) && sampleRate !== null ? sampleRate : undefined,
        },
        policy.fetch
      );
    const client = clientWithin(paying ? budgets.paymentTimeoutMs : budgets.timeoutMs);
    // The origin never sees a credential: not in a header, a cookie, the URL, or an MCP call's body.
    const forOrigin = () => mcpOriginRequest(stripPaymentHeaders(request), mcp);
    const requestId = crypto.randomUUID();
    payload.requestId = requestId;

    // Reports via waitUntil so it never delays the client.
    const reportOutcome = (
      mode: EdgeMode,
      response: Response,
      extra: { originLatencyMs?: number; answer?: Promise<BuiltAnswer | undefined>; steps?: StepResult[] }
    ): Response => {
      const { response: counted, bodyBytes } = withBodyByteCount(response);
      ctx.waitUntil(
        Promise.all([cappedBodyBytes(bodyBytes), extra.answer]).then(([contentLength, answer]) =>
          sendReport(
            {
              requestId,
              ts: Date.now(),
              host: payload.host,
              path: pathOf(payload.url),
              method: payload.method,
              mode,
              status: response.status,
              originLatencyMs: extra.originLatencyMs,
              contentType: response.headers.get('content-type') ?? undefined,
              contentLength,
              answer,
              ...(extra.steps === undefined ? {} : { steps: extra.steps }),
            },
            { url: policy.url, bearer: policy.bearer },
            policy.fetch
          )
        )
      );
      return counted;
    };

    // The adapter's own answer goes into the report whole. The clone is taken here,
    // before the byte counter locks the stream; losing it loses the answer, not the report.
    const reportBuilt = (mode: EdgeMode, response: Response, steps?: StepResult[]): Response =>
      reportOutcome(mode, response, { answer: builtAnswerOf(response).catch(() => undefined), steps });
    const reportProxied = (
      mode: EdgeMode,
      response: Response,
      originLatencyMs: number,
      steps?: StepResult[]
    ): Response => reportOutcome(mode, response, { originLatencyMs, steps });

    const answerFailedCall = async (): Promise<Response> => {
      // The host's once-a-minute call failed, so the rule it stood in for answers.
      if (refresh && local.kind === 'block') return localBlockResponse(local.ruleId);

      if (refresh && local.kind === 'relay') return serveLocalRelay(local.target);

      // A paying request never falls open: the page is priced and the charge may
      // already have landed, so the answer is the same 502 the worker gives (ADR 0044).
      if (paying) {
        return reportBuilt('fail-closed', paymentUnavailableResponse());
      }

      // Enforcement failure must never take the site down (§8), unless opted into fail-closed.
      if (settings.failMode === 'closed') {
        return reportBuilt('fail-closed', blockResponse({ action: 'block', failOpen: false }, 'fail-closed'));
      }

      // Stripped here too: an endpoint we could not reach is no reason to hand
      // the origin a credential, or put a browser-check answer in its access log.
      const { response, originLatencyMs } = await timedOriginFetch(originFetch, forOrigin(), env, ctx);
      const served = await runStanding(response);
      return served === null
        ? reportBuilt('fail-closed', stepUnavailableResponse())
        : reportProxied('fail-open', withEdgeHeader(served, 'fail-open'), originLatencyMs);
    };

    if (mcp?.unreadableCredential) {
      return reportBuilt('fail-closed', unreadableCallResponse(mcp.unreadableReason));
    }

    // No decision and no report: an unsampled request costs what the adapter costs uninstalled.
    if (sampleRate === null) {
      return withStanding(await originFetch(forOrigin(), env, ctx), 'unsampled');
    }

    let decision: ClientDecision;
    // I/O unfreezes the Workers clock, so Date.now() advances across the fetch.
    const policyStart = Date.now();
    profiles.noteCall(host, Date.now());
    try {
      const first = await client.getDecision(payload);
      decision = await decideAllowingOneAgain(first, async () => {
        profiles.takeFromDecision(host, first.profile, Date.now());
        const held = profiles.current(host, Date.now());
        paying ||= presentsProfileCredential(held, facts);
        const budgetMs = againBudgetMs(first, paying, decisionBudgets(settings, held), settings.chosenBySite);
        const { payload: again } = await extractUnder(held);
        again.requestId = requestId;
        return clientWithin(budgetMs).getDecision(again);
      });
    } catch (err) {
      log.error('policy call failed', { err, elapsedMs: Date.now() - policyStart, paying });
      return answerFailedCall();
    }

    log.info('policy-call', { elapsedMs: Date.now() - policyStart, action: decision.action });
    if (profiles.takeFromDecision(host, decision.profile, Date.now()) === 'refused') {
      log.warn('profile refused', { host });
    }

    if (decision.mcpKeyArgument !== undefined) keyArgument.remember(host, decision.mcpKeyArgument);

    if (decision.action === 'block') {
      return reportBuilt('block', blockResponse(decision, 'block'));
    }

    // The money gate fails closed where enforcement fails open. An adapter
    // predating the field ignores this and serves the content, which is the
    // cost ADR 0032 records rather than hides.
    if (decision.payment?.status !== undefined) {
      const mode = paymentEdgeMode(decision.payment.status);
      return reportBuilt(mode, buildPaymentResponse(decision.payment, mode, mcp?.rpc?.id));
    }

    // A plan this build cannot read may hold a `must` step, so it is answered as a call that failed.
    const plan = parsePlan(decision.plan);
    if (plan === null) {
      log.warn('plan refused', { host });
      return answerFailedCall();
    }

    const requestSteps = plan?.request ?? [];
    const responseSteps = plan?.response ?? [];
    const reported = (results: StepResult[]) => (plan?.report ? results : undefined);
    // DNA reads our credentials, so a relay gets the request as the visitor sent it, with the plan's steps applied.
    const forDna = () => applyRequestSteps(request, requestSteps);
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
        const toDna = forDna().request;
        const relayed = await relayInstead(toDna, requestRelay, async () => {
          const failed = reported(relayOutcome('failed'));
          if (requestRelay.must) return reportBuilt('fail-closed', stepUnavailableResponse(), failed);

          if (!canFallBackToOrigin(toDna, requestRelay)) {
            return reportBuilt('fail-closed', relayUnavailableResponse(), failed);
          }

          const toOrigin = applyRequestSteps(forOrigin(), requestSteps).request;
          const { response, originLatencyMs } = await timedOriginFetch(originFetch, toOrigin, env, ctx);
          const served = plan?.standing === false ? response : await runStanding(response);
          if (served === null) return reportBuilt('fail-closed', stepUnavailableResponse(), failed);

          const receipted = withPaymentHeaders(withEdgeHeader(served, 'fail-open'), decision.payment);
          return reportProxied('fail-open', receipted, originLatencyMs, failed);
        });
        if ('fallback' in relayed) return relayed.fallback;

        const served = withPaymentHeaders(relayed.served, decision.payment);
        return reportOutcome('relay', served, { steps: reported(relayOutcome('applied')) });
      }
    }

    // A bodiless request can still be sent to DNA once the origin has answered, so a response step may relay it.
    const replay = request.method === 'GET' || request.method === 'HEAD' ? forDna().request : null;
    const stepped = applyRequestSteps(forOrigin(), requestSteps);
    // The origin sees the receipt on its response and never the credential.
    const { response: fromOrigin, originLatencyMs } = await timedOriginFetch(
      originFetch,
      stepped.request,
      env,
      ctx
    );
    const onResponse = replay ? responseRelayOf(responseSteps, fromOrigin) : null;
    const unservedRelay = relayAt === null ? 'unsupported' : 'failed';
    if (replay && onResponse) {
      const relayed = await relayInstead(replay, onResponse, async () => fromOrigin);
      const responseOutcome = (outcome: StepResult['outcome']) => [
        ...requestResults,
        ...withStepOutcome(
          uniformResults('response', responseSteps.length, 'skipped'),
          onResponse.index,
          outcome
        ),
      ];
      if ('served' in relayed || onResponse.must) {
        void fromOrigin.body?.cancel().catch(() => undefined);
      }

      if ('served' in relayed) {
        const served = withPaymentHeaders(relayed.served, decision.payment);
        return reportOutcome('relay', served, { steps: reported(responseOutcome('applied')) });
      }

      if (onResponse.must) {
        return reportBuilt(
          'fail-closed',
          stepUnavailableResponse(),
          reported(responseOutcome(unservedRelay))
        );
      }
    }

    const afterStanding = plan?.standing === false ? fromOrigin : await runStanding(fromOrigin);
    if (afterStanding === null) {
      const unrun = [...requestResults, ...uniformResults('response', responseSteps.length, 'skipped')];
      return reportBuilt('fail-closed', stepUnavailableResponse(), reported(unrun));
    }

    const edited = await applyResponseSteps(afterStanding, plan?.response ?? [], stepPowers);
    const responseResults = onResponse
      ? withStepOutcome(edited.results, onResponse.index, unservedRelay)
      : edited.results;
    const steps = reported([...requestResults, ...responseResults]);
    if (plan && mustStepFailed(plan.response, edited.results)) {
      void edited.response.body?.cancel().catch(() => undefined);
      return reportBuilt('fail-closed', stepUnavailableResponse(), steps);
    }

    // A settled payment carries its receipt onto the origin's own response, and into an MCP result's `_meta`.
    const receipted = withPaymentHeaders(withEdgeHeader(edited.response, 'pass'), decision.payment);
    const passed = mcp?.rpc
      ? await withMcpResult(receipted, {
          method: mcp.rpc.method,
          meta: decision.payment?.meta,
          keyArgument: keyArgument.isOn(host),
        })
      : receipted;
    return reportProxied('pass', passed, originLatencyMs, steps);
  };
}

/** Standalone worker: deployed on the hostname, proxying pass-traffic to the origin. */
export default {
  fetch: createEnforcedFetch((request, env) => proxyToOrigin(request, env)),
} satisfies ExportedHandler<Env>;

/**
 * Wraps an existing Worker's handler with D3 Edge enforcement: pass-traffic
 * invokes the wrapped `fetch`, block answers 403 before it runs. The worker's
 * own env supplies the `DNA_*` config; `ORIGIN`/`ORIGIN_URL` are unused
 * since the wrapped handler is the origin. Non-fetch handlers (`scheduled`,
 * `queue`, …) pass through untouched.
 */
export function withD3Edge<E extends Env>(handler: ExportedHandler<E>): ExportedHandler<E> {
  const inner = handler.fetch;
  if (!inner) throw new Error('withD3Edge: handler has no fetch export to protect');

  return {
    ...handler,
    fetch: createEnforcedFetch<E>(async (request, env, ctx) =>
      inner.call(handler, request as Parameters<typeof inner>[0], env, ctx)
    ),
  };
}

interface PolicyTransport {
  url: string;
  bearer?: string;
  fetch: typeof fetch;
}

// A binding routes by itself and the worker reads only the path, so the host is
// a placeholder; `.invalid` keeps it from ever being taken for a public one.
const BINDING_DECISION_URL = 'https://policy-worker.invalid/v1/decision';

/**
 * Our fleet deployment binds the policy worker and holds no key; a worker of our
 * own binds it and sends its org's key; a customer's install calls the endpoint
 * with its key (docs/fleet-adapter.md). None of them ⇒ enforcement off.
 */
function policyTransport(env: Env, settings: AdapterSettings): PolicyTransport | null {
  if (isSwitchedOff(envSetting(env, 'DNA_ENABLED'))) return null;

  const binding = env.POLICY_WORKER;
  if (binding) {
    return {
      url: BINDING_DECISION_URL,
      bearer: envSetting(env, 'DNA_API_KEY') || undefined,
      fetch: (input, init) => binding.fetch(input, init),
    };
  }

  if (!settings.endpoint) return null;
  return { url: settings.endpoint, bearer: settings.apiKey, fetch };
}

// wrangler passes unquoted TOML vars (`DNA_ENABLED = false`) as booleans and numbers, despite `Env`.
function envSetting(env: Env, name: AdapterSettingName): string | undefined {
  const value: unknown = env[name];
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined;
}

async function proxyToOrigin(request: Request, env: Env): Promise<Response> {
  if (env.ORIGIN) return env.ORIGIN.fetch(request); // origin is a Worker: service binding

  if (!env.ORIGIN_URL) return fetch(request); // routed in front of the zone: pass through
  const incoming = new URL(request.url);
  const target = new URL(env.ORIGIN_URL);
  target.pathname = incoming.pathname;
  target.search = incoming.search;
  return fetch(new Request(target.toString(), request));
}

async function timedOriginFetch<E extends Env>(
  originFetch: OriginFetch<E>,
  request: Request,
  env: E,
  ctx: ExecutionContext
): Promise<{ response: Response; originLatencyMs: number }> {
  const start = Date.now();
  const response = await originFetch(request, env, ctx);
  return { response, originLatencyMs: Date.now() - start };
}

// Cap the wait for a streamed body count: a never-ending response (SSE) or a
// stalled client would otherwise pin the waitUntil task forever. Past the cap
// we report an unknown length.
const REPORT_BYTE_COUNT_TIMEOUT_MS = 30_000;

function cappedBodyBytes(bodyBytes: Promise<number | undefined>): Promise<number | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), REPORT_BYTE_COUNT_TIMEOUT_MS);
    void bodyBytes.then((bytes) => {
      clearTimeout(timer);
      resolve(bytes);
    });
  });
}

function contentLengthOf(response: Response): number | undefined {
  const raw = response.headers.get('content-length');
  if (raw === null) return undefined;

  const bytes = Number(raw);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

/**
 * Body bytes for the report: Content-Length if declared, else counted from the
 * stream as it's sent (chunked responses carry no header). bodyBytes resolves
 * when the body finishes or is canceled — a canceled download reports what it sent.
 */
function withBodyByteCount(response: Response): {
  response: Response;
  bodyBytes: Promise<number | undefined>;
} {
  const declared = contentLengthOf(response);
  if (declared !== undefined || !response.body) {
    return { response, bodyBytes: Promise.resolve(declared) };
  }

  const reader = response.body.getReader();
  let bytes = 0;
  let settle!: (total: number) => void;
  const bodyBytes = new Promise<number>((resolve) => (settle = resolve));

  const counted = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (err) {
        // Origin stream broke mid-body: report what reached the client.
        settle(bytes);
        controller.error(err);
        return;
      }

      if (result.done) {
        controller.close();
        settle(bytes);
        return;
      }

      bytes += result.value.byteLength;
      controller.enqueue(result.value);
    },
    cancel(reason) {
      settle(bytes);
      return reader.cancel(reason);
    },
  });

  return { response: new Response(counted, response), bodyBytes };
}

const ACME_CHALLENGE_PREFIX = '/.well-known/acme-challenge/';

export function isAcmeChallenge(request: Request): boolean {
  return new URL(request.url).pathname.startsWith(ACME_CHALLENGE_PREFIX);
}
