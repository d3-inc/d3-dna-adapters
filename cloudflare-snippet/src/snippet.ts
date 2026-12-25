/**
 * DNA enforcement as a Cloudflare Snippet — the no-Worker install for zones on
 * any paid plan. This is the source; `cloudflare-snippet/snippet.js` is what a
 * customer pastes, built from here by `pnpm generate:snippet`.
 *
 * Everything shared with the npm adapters comes from packages/protocol, so the
 * forwarding caps, the credential names and the payment answer have one
 * implementation rather than a copy that drifts. What stays here is what only a
 * Snippet does: the pasted CONFIG, the sampling draw, a body cap that fits
 * 2 MB of memory, and which of a plan's steps it can run.
 *
 * Imported by module path, never from the package barrel: the barrel re-exports
 * the logger, which pulls 48 KB of logtape into a 32 KB budget.
 */
import {
  FORWARDED_HEADER_SET,
  HEADER_LENGTH_CAPS,
  ownCredentialHeaders,
  sha256ContentDigest,
} from '../../packages/protocol/src/adapter/extract';
import {
  NO_EXCLUSIONS,
  exclusionOverflowWarning,
  forwardAll,
  heldField,
  parseExclusionList,
  withheldOf,
  type ForwardExclusions,
  type ForwardedRequest,
} from '../../packages/protocol/src/adapter/forward-all';
import { FORWARDED_MAX_NAMES } from '../../packages/protocol/src/adapter/forwarding.constants';
import {
  blockResponse,
  paymentUnavailableResponse,
  withEdgeHeader,
} from '../../packages/protocol/src/adapter/edge-response';
import {
  buildPaymentResponse,
  paymentEdgeMode,
  withPaymentHeaders,
} from '../../packages/protocol/src/adapter/payment-response';
import {
  applyHeaderStep,
  applyRequestSteps,
  conditionHolds,
  hasUnreadRequiredStep,
  isHeaderStep,
  isRequiredStep,
  parsePlanWith,
  plannedRequestRelay,
  stepUnavailableResponse,
} from '../../packages/protocol/src/adapter/plan';
import {
  canFallBackToOrigin,
  relayEndpoint,
  relayToDna,
  relayUnavailableResponse,
  type RelayEndpoint,
} from '../../packages/protocol/src/adapter/relay';
import { SAMPLE_RATE_HEADER } from '../../packages/protocol/src/adapter/sampling';
import { countableSampleRate, isSwitchedOff } from '../../packages/protocol/src/adapter/settings.utils';
import type {
  ClientDecision,
  NamedValues,
  PaymentInstruction,
  Plan,
  RelayTarget,
  RequestPayload,
  ResponseStep,
} from '../../packages/protocol/src/types';
import { requestPresentsPayment, stripPaymentHeaders } from '../../packages/protocol/src/x402/payment-header';

export interface SnippetConfig {
  /** The org's API key, sent as `Authorization: Bearer`. Set ⇒ DNA is on, calling the default endpoint. */
  apiKey?: string;
  /** Decision endpoint override. Empty string disables enforcement: pure passthrough. */
  endpoint?: string;
  /** `false` disables enforcement without removing the key. */
  enabled?: boolean;
  /** @deprecated `endpoint`. Unlike `apiKey`, `adapterKey` needs this set to switch DNA on. */
  policyWorkerUrl?: string;
  /** @deprecated `apiKey` */
  adapterKey?: string;
  timeoutMs: number;
  paymentTimeoutMs: number;
  /** `open` passes traffic when the decision call fails. A request presenting a payment never falls open. */
  failMode: 'open' | 'closed';
  /** Fraction of requests that get a decision call, as 1/n. A request presenting a payment is always sampled. Below 1, each call sends `x-d3-sample-rate`. */
  sampleRate: number;
  alwaysSampleSigned: boolean;
  /** Comma-separated names DNA is never sent; it reads each as kept back rather than absent. */
  excludeHeaders?: string;
  excludeCookies?: string;
  /** Comma-separated names whose value DNA always gets. A cookie, or a header that reads like a credential, otherwise goes by name alone. */
  sendHeaders?: string;
  sendCookies?: string;
  /** `false` turns relay off: a relay step then goes to the origin, or answers 502 under `onFail: "error"`. */
  relay?: boolean;
}

const DEFAULT_ENDPOINT = 'https://edge-api.d3.com/v1/decision';

/**
 * What this recipe does with the endpoint's answer (ADR 0068), not a version.
 * 2 forwards every header, and names every cookie, but the site's exclusions, which is what
 * carries a visitor id back to the endpoint — read the row in README.md before
 * changing it, and bump it only with the behaviour.
 */
const ADAPTER_SET = 2;

/** Our build of this file, by its own version. A copy you change sends a type of its own (PROTOCOL.md, Naming your adapter). */
const DNA_ADAPTER = 'snippet:2.4.0';

/** Snippets get 2 MB of memory, so only bodies up to this size are hashed. */
const MAX_HASHED_BODY_BYTES = 1_000_000;

/** The on switch, as in the npm adapters: an endpoint, or an API key that then calls the default one. */
export function dnaEndpoint(config: SnippetConfig): string | undefined {
  if (isSwitchedOff(config.enabled)) return undefined;

  const endpoint = config.endpoint ?? config.policyWorkerUrl;
  if (endpoint !== undefined) return endpoint || undefined;

  return config.apiKey ? DEFAULT_ENDPOINT : undefined;
}

export function createSnippet(config: SnippetConfig): { fetch(request: Request): Promise<Response> } {
  // `||`, not `??`: an empty apiKey must not hide an earlier CONFIG's adapterKey.
  const apiKey = config.apiKey || config.adapterKey;
  const endpoint = dnaEndpoint(config);
  const exclude = exclusionsOf(config);
  const send = {
    headers: parseExclusionList(config.sendHeaders, { lowercase: true }),
    cookies: parseExclusionList(config.sendCookies, { lowercase: false }),
  };
  const relayAt = endpoint
    ? relayEndpoint({
        decisionUrl: endpoint,
        bearer: apiKey,
        binding: false,
        exclude,
        enabled: !isSwitchedOff(config.relay),
      })
    : null;
  // Unlike the Worker adapter there is no outcome report: Snippets have no
  // waitUntil, so the request is logged at decision time and nothing more.
  return {
    async fetch(request: Request): Promise<Response> {
      if (!endpoint) return withEdgeHeader(await fetch(request), 'disabled');

      const paying = requestPresentsPayment(request);
      // No Response clone and no header either: an unsampled request costs what
      // the snippet costs uninstalled. Sampling out a payment would serve a page
      // someone paid for to everyone free, so it is exempt.
      //
      // Still stripped, though: a credential or a browser-check answer must not
      // reach the origin because a draw went the other way, and the stripper
      // returns the request untouched when there is nothing on it.
      const sampleRate = drawSampleRate(request, config, paying);
      if (sampleRate === null) return fetch(stripPaymentHeaders(request));

      let decision: ClientDecision;
      // Absent, `x-d3-sample-rate` reads as 1 at the endpoint, so a site that doesn't sample sends nothing new.
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
            'dna-adapter': DNA_ADAPTER,
            ...(config.sampleRate < 1 ? { [SAMPLE_RATE_HEADER]: String(sampleRate) } : {}),
          },
          body: JSON.stringify(await extractPayload(request, exclude, send)),
          signal: AbortSignal.timeout(paying ? config.paymentTimeoutMs : config.timeoutMs),
        });
        if (!res.ok) throw new Error(`policy worker HTTP ${res.status}`);

        decision = (await res.json()) as ClientDecision;
        if (decision.action !== 'pass' && decision.action !== 'block') {
          throw new Error('policy worker returned an invalid decision');
        }
      } catch (err) {
        console.error('d3-edge policy call failed', err);
        return answerFailedCall(request, paying, config);
      }

      if (decision.action === 'block') return blockResponse(decision, 'block');

      const payment = decision.payment;
      if (payment?.status !== undefined) {
        return buildPaymentResponse(payment, paymentEdgeMode(payment.status));
      }

      const plan = parsePlanWith(decision.plan, noPageEdits);
      if (plan === null) {
        console.error('d3-edge plan refused');
        return withPaymentHeaders(await answerFailedCall(request, paying, config), payment);
      }

      if (plan !== undefined && holdsRequiredStepItCannotRun(plan)) return stepUnavailableResponse(payment);

      const requestSteps = plan?.request ?? [];
      const relay = plannedRequestRelay(requestSteps);
      if (plan && relay && relayAt) return relayInstead(request, plan, relay, relayAt, payment);

      if (relay?.onFail === 'error') return relayUnavailableResponse(payment);

      const toOrigin = applyRequestSteps(stripPaymentHeaders(request), requestSteps);
      const response = withHeaderSteps(await fetch(toOrigin), plan?.response ?? []);
      return withPaymentHeaders(withEdgeHeader(response, 'pass'), payment);
    },
  };
}

async function answerFailedCall(request: Request, paying: boolean, config: SnippetConfig): Promise<Response> {
  // The page is priced and the charge may already have landed, so falling
  // open here would serve a paid page free.
  if (paying) return paymentUnavailableResponse();

  // Enforcement failure must never take the site down, unless opted in.
  if (config.failMode === 'closed') return blockResponse({ action: 'block' }, 'fail-closed');

  // Stripped on the way out too: an endpoint we could not reach is no
  // reason to hand the origin a credential or a check answer.
  return withEdgeHeader(await fetch(stripPaymentHeaders(request)), 'fail-open');
}

/** Page edits are left out to fit 32 KB, so an `html.insert` reads as a step this build does not know. */
function noPageEdits(): null {
  return null;
}

/** Header steps are all a Snippet runs on the origin's answer: a response relay is a third subrequest on Pro. */
function holdsRequiredStepItCannotRun({ request, response }: Plan): boolean {
  return (
    hasUnreadRequiredStep(request) || response.some((step) => isRequiredStep(step) && !isHeaderStep(step))
  );
}

/** The origin's answer with each response header step whose `when` holds on it; every other step is skipped. */
function withHeaderSteps(response: Response, steps: readonly ResponseStep[]): Response {
  if (!steps.some(isHeaderStep)) return response;

  const edited = new Response(response.body, response);
  for (const step of steps) {
    if (isHeaderStep(step) && conditionHolds(step.when, edited)) applyHeaderStep(edited.headers, step);
  }

  return edited;
}

/**
 * Sends the visitor's request, with the plan's steps and our credentials, to
 * DNA's relay instead of the origin. On Pro that is the second and last
 * subrequest, so falling back to the origin may be refused by the platform:
 * that refusal answers as the failed relay it is.
 */
async function relayInstead(
  request: Request,
  plan: Plan,
  target: RelayTarget,
  at: RelayEndpoint,
  payment: PaymentInstruction | undefined
): Promise<Response> {
  const ip = request.headers.get('cf-connecting-ip');
  const served = await relayToDna(
    applyRequestSteps(request, plan.request),
    at,
    target,
    ip === null ? {} : { ip }
  );
  if (served !== null) return withPaymentHeaders(served, payment);

  console.error('d3-edge relay not served');
  if (!canFallBackToOrigin(request.method, target)) return relayUnavailableResponse(payment);

  try {
    const toOrigin = applyRequestSteps(stripPaymentHeaders(request), plan.request);
    const response = withHeaderSteps(await fetch(toOrigin), plan.response);
    return withPaymentHeaders(withEdgeHeader(response, 'fail-open'), payment);
  } catch (err) {
    console.error('d3-edge origin fallback failed', err);
    return relayUnavailableResponse(payment);
  }
}

/** The site's kept-back names. DNA is told which, so a rule on one is skipped rather than read as absent. */
function exclusionsOf(config: SnippetConfig): ForwardExclusions {
  const headers = parseExclusionList(config.excludeHeaders, { lowercase: true });
  const cookies = parseExclusionList(config.excludeCookies, { lowercase: false });
  // Past the names the payload echoes, DNA reads every name of that kind a
  // request lacks as kept back and skips the rules that check one. The SDKs log
  // this through their logger; a Snippet has only the console.
  const overflow = exclusionOverflowWarning({ headers, cookies });
  if (overflow !== undefined) console.warn(`d3-edge: ${overflow}`);

  return headers.length === 0 && cookies.length === 0 ? NO_EXCLUSIONS : { headers, cookies };
}

// null means sampled out. An always-sent request reports 1: it stands only for itself.
function drawSampleRate(request: Request, config: SnippetConfig, paying: boolean): number | null {
  if (paying) return 1;

  if (config.alwaysSampleSigned && isSigned(request)) return 1;

  const rate = config.sampleRate > 0 ? countableSampleRate(config.sampleRate) : config.sampleRate;
  return Math.random() < rate ? rate : null;
}

function isSigned(request: Request): boolean {
  return request.headers.has('signature') || request.headers.has('signature-input');
}

/**
 * `extractPayload` from packages/protocol, but reading the body under a cap: a
 * Snippet has 2 MB of memory where a Worker has 128, and the protocol's version
 * buffers whatever arrives. Everything else it does — the caps, the forwarding,
 * what the payload says it held back — is the protocol's own code.
 */
async function extractPayload(
  request: Request,
  exclude: ForwardExclusions,
  send: NamedValues
): Promise<RequestPayload> {
  const url = new URL(request.url);
  const forwarded = forwardAll(request.headers, exclude, HEADER_LENGTH_CAPS, send);
  const { headers, droppedHeaders, cookies, droppedCookies, droppedUnlisted } = forwarded;

  Object.assign(headers, ownCredentialHeaders(request.headers.get('cookie')));

  // Overwrite content-digest with the real body's digest so a tampered body
  // fails verification downstream — never forward the client's claim. A body too
  // large to hash strips the claim instead: the request then classifies as
  // unverified rather than carrying a digest nothing checked.
  const canHaveBody = request.method !== 'GET' && request.method !== 'HEAD';
  if (canHaveBody && request.body !== null) {
    const body = await readBodyUpTo(request, MAX_HASHED_BODY_BYTES);
    if (body === null) {
      // Named, not just removed: unnamed, the endpoint reads a signature over
      // `content-digest` as covering a header the agent never sent, and the
      // record blames the agent for a cap of ours. `delete` alone is true
      // whether or not the claim was there, so the presence test decides.
      if ('content-digest' in headers) {
        delete headers['content-digest'];
        nameDropped(forwarded, 'content-digest');
      }
    } else if (body.byteLength > 0 || 'content-digest' in headers) {
      headers['content-digest'] = await sha256ContentDigest(body);
    }
  } else if ('content-digest' in headers) {
    // An empty body must not smuggle a forged digest past this.
    headers['content-digest'] = await sha256ContentDigest(new ArrayBuffer(0));
  }

  return {
    requestId: crypto.randomUUID(),
    adapterSet: ADAPTER_SET,
    headerSet: FORWARDED_HEADER_SET,
    ip: request.headers.get('cf-connecting-ip') ?? undefined,
    secure: url.protocol === 'https:',
    method: request.method,
    url: url.pathname + url.search,
    host: url.host,
    timestamp: new Date().toISOString(),
    headers,
    cookies,
    ...(droppedHeaders.length > 0 ? { droppedHeaders } : {}),
    ...(droppedCookies.length > 0 ? { droppedCookies } : {}),
    ...heldField(forwarded.held),
    ...withheldOf(exclude, droppedUnlisted),
  };
}

/**
 * Names a header this file dropped after `forwardAll` finalised its list. The
 * list is already at its limit when it is full, so a name added past that goes
 * unlisted and the flag says so — a 129th name is a list the endpoint does not
 * read as one, and every unnamed drop would read as a header the agent never sent.
 */
function nameDropped(forwarded: ForwardedRequest, name: string): void {
  if (forwarded.droppedHeaders.length < FORWARDED_MAX_NAMES) forwarded.droppedHeaders.push(name);
  else forwarded.droppedUnlisted.headers = true;
}

/**
 * Reads a clone of the body, giving up (null) past maxBytes — Content-Length can
 * lie, so the cap is enforced on actual bytes, not the header.
 */
async function readBodyUpTo(request: Request, maxBytes: number): Promise<ArrayBuffer | null> {
  const reader = request.clone().body!.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    total += value.byteLength;
    if (total > maxBytes) {
      // Best-effort, not awaited: cancelling a cloned body's reader only settles
      // once the clone's other branch is consumed on some runtimes.
      reader.cancel().catch(() => {});
      return null;
    }

    chunks.push(value);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body.buffer;
}

declare const CONFIG: SnippetConfig;

export default createSnippet(CONFIG);
