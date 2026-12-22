import {
  ADAPTER_SET,
  blockResponse,
  buildPaymentResponse,
  builtAnswerOf,
  configureEdgeLogging,
  createHttpPolicyClient,
  drawSampleRate,
  edgeLogger,
  edgeRequestPresentsPayment,
  extractEdgeRequest,
  followsSamePageRedirect,
  McpKeyArgumentMemory,
  mcpOriginRequest,
  isSwitchedOff,
  readAdapterSettings,
  pathOf,
  paymentEdgeMode,
  paymentUnavailableResponse,
  parsedUrl,
  samePageRedirectTarget,
  sendReport,
  isSiteMcpOrigin,
  serveSiteMcp,
  SITE_MCP_PATH,
  siteMcpRelay,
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
} from '@d3-inc/d3-dna-protocol';
import { ADAPTER_NAME } from './adapter-name';
import type { Env } from './env';
import { handshakeFromTlsClientAuth } from './handshake';
import { networkFactsFromCf } from './network-facts';

export type { Env } from './env';

configureEdgeLogging();
const log = edgeLogger('cloudflare-adapter');

const keyArgument = new McpKeyArgumentMemory();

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

    // Cloudflare-specific, so core stays platform-free: the client IP comes from
    // cf-connecting-ip, and the client certificate and connection facts from the
    // handshake this zone terminated (never from a header — see ExtractOptions).
    const cf = (request as Request<unknown, IncomingRequestCfProperties>).cf;
    const host = url.host;
    const { payload, mcp } = await extractEdgeRequest(request, {
      ip: request.headers.get('cf-connecting-ip') ?? undefined,
      handshake: handshakeFromTlsClientAuth(cf?.tlsClientAuth),
      network: networkFactsFromCf(cf),
      debugHeaders: settings.debugLogRawPayload,
      // This adapter honours every revision: the forwarding, the MCP lift, strip and answer.
      adapterSet: ADAPTER_SET,
      exclude: settings.exclude,
    });
    if (supportsSiteMcp) payload.supportsSiteMcp = true;

    // Presence of a credential is all the adapter needs to tell the two budgets
    // apart, and it never decodes one (ADR 0032 decision 1); one lifted from an
    // MCP call's body counts when the payload carries it.
    const paying = edgeRequestPresentsPayment(request, payload);
    const sampleRate = drawSampleRate(request, settings.sampleRate, paying);
    const client = createHttpPolicyClient(
      {
        url: policy.url,
        bearer: policy.bearer,
        timeoutMs: paying ? settings.paymentTimeoutMs : settings.timeoutMs,
        adapterName: ADAPTER_NAME,
        sampleRate: settings.sampleRate < 1 && sampleRate !== null ? sampleRate : undefined,
      },
      policy.fetch
    );
    // The origin never sees a credential: not in a header, a cookie, the URL, or an MCP call's body.
    const forOrigin = () => mcpOriginRequest(stripPaymentHeaders(request), mcp);
    const requestId = crypto.randomUUID();
    payload.requestId = requestId;

    // Reports via waitUntil so it never delays the client.
    const reportOutcome = (
      mode: EdgeMode,
      response: Response,
      extra: { originLatencyMs?: number; answer?: Promise<BuiltAnswer | undefined> }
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
    const reportBuilt = (mode: EdgeMode, response: Response): Response =>
      reportOutcome(mode, response, { answer: builtAnswerOf(response).catch(() => undefined) });
    const reportProxied = (mode: EdgeMode, response: Response, originLatencyMs: number): Response =>
      reportOutcome(mode, response, { originLatencyMs });

    if (mcp?.unreadableCredential) {
      return reportBuilt('fail-closed', unreadableCallResponse(mcp.unreadableReason));
    }

    // No decision and no report: an unsampled request costs what the adapter costs uninstalled.
    if (sampleRate === null) return withEdgeHeader(await originFetch(forOrigin(), env, ctx), 'unsampled');

    let decision: ClientDecision;
    // I/O unfreezes the Workers clock, so Date.now() advances across the fetch.
    const policyStart = Date.now();
    try {
      decision = await client.getDecision(payload);
    } catch (err) {
      log.error('policy call failed', { err, elapsedMs: Date.now() - policyStart, paying });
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
      return reportProxied('fail-open', withEdgeHeader(response, 'fail-open'), originLatencyMs);
    }

    log.info('policy-call', { elapsedMs: Date.now() - policyStart, action: decision.action });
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

    // The origin sees the receipt on its response and never the credential.
    const fetchPassed = followsSamePageRedirect(request.method, decision.payment)
      ? followingSamePageRedirect(originFetch)
      : originFetch;
    const { response, originLatencyMs } = await timedOriginFetch(fetchPassed, forOrigin(), env, ctx);
    // A settled payment carries its receipt onto the origin's own response, and into an MCP result's `_meta`.
    const receipted = withPaymentHeaders(withEdgeHeader(response, 'pass'), decision.payment);
    const passed = mcp?.rpc
      ? await withMcpResult(receipted, {
          method: mcp.rpc.method,
          meta: decision.payment?.meta,
          keyArgument: keyArgument.isOn(host),
        })
      : receipted;
    return reportProxied('pass', passed, originLatencyMs);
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

/** The worker has already charged, and the agent may keep no cookie to carry the payment to the site's new address. */
function followingSamePageRedirect<E extends Env>(originFetch: OriginFetch<E>): OriginFetch<E> {
  return async (request, env, ctx) => {
    const sent = new Request(request, { redirect: 'manual' });
    const response = await originFetch(sent, env, ctx);
    const target = samePageRedirectTarget(sent, response);
    if (target === null) return response;

    let followed: Response;
    try {
      followed = await originFetch(new Request(target, sent), env, ctx);
    } catch {
      return response;
    }

    response.body?.cancel().catch(() => undefined);
    return withLocationResolvedFrom(followed, target);
  };
}

/** The client reads a relative `Location` against the address it asked for, not the one the adapter followed to. */
function withLocationResolvedFrom(response: Response, base: URL): Response {
  const location = response.headers.get('location');
  const resolved = location === null ? null : parsedUrl(location, base);
  if (resolved === null || resolved.href === location) return response;

  const headers = new Headers(response.headers);
  headers.set('location', resolved.href);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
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
