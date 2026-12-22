import { cookieHeaderWithout, stripOwnCookies } from '../pay-session';
import type { PaymentInstruction, RelayTarget } from '../types';
import { ownCredentialHeaders } from './extract';
import { failClosedResponse } from './edge-response';
import type { ForwardExclusions } from './forward-all';
import { HOP_BY_HOP_HEADERS, NEVER_FORWARDED_HEADERS } from './forwarding.constants';
import { forwardAuthPaymentHeaders, withPaymentHeaders } from './payment-response';
import type { ProfileStore } from './profile-store';
import { RELAY_BUDGET_MS } from './relay-target';

export const RELAY_PATH = '/v1/relay';

/** The endpoint marks an answer it means the visitor to see; anything else is an error of the relay itself. */
export const RELAY_HEADER = 'x-d3-relay';

/** Names the service on a forward-auth answer that relays; a build that cannot relay never reads it. */
export const FORWARD_AUTH_RELAY_HEADER = 'x-d3-relay-to';

/** On a forward-auth answer that relays: a failed relay may serve the origin. Absent, it answers 502. */
export const FORWARD_AUTH_RELAY_FALLBACK_HEADER = 'x-d3-relay-fallback';

// What the visitor sent the site, not DNA: the site's own login and session stay with the site.
const SITE_CREDENTIALS = new Set(['authorization', 'cookie']);

export interface RelayEndpoint {
  url: string;
  /** Absent on a service binding, which the worker authenticates by itself. */
  bearer?: string;
  exclude: ForwardExclusions;
  /** The site's own lock on `carry`: off unless `DNA_RELAY_CARRY=true`. */
  carryAllowed: boolean;
}

export type RelayOutcome = { kind: 'served'; response: Response } | { kind: 'declined' } | { kind: 'failed' };

export interface RelayOptions {
  ip?: string;
  fetchImpl?: typeof fetch;
}

export interface RelayEndpointOptions {
  decisionUrl: string;
  bearer: string | undefined;
  binding: boolean;
  exclude: ForwardExclusions;
  enabled: boolean;
  carryAllowed?: boolean;
}

/**
 * `/v1/relay` beside the decision URL the adapter already calls, over HTTPS only. Null when relay is switched off,
 * or when nothing would authenticate the relay: no key and no service binding.
 */
export function relayEndpoint(options: RelayEndpointOptions): RelayEndpoint | null {
  const { decisionUrl, bearer, binding, exclude, enabled, carryAllowed = false } = options;
  if (!enabled || (!bearer && !binding)) return null;

  try {
    const url = new URL(RELAY_PATH, decisionUrl);
    if (url.protocol !== 'https:' || url.username || url.password) return null;

    return { url: url.href, ...(bearer ? { bearer } : {}), exclude, carryAllowed };
  } catch {
    return null;
  }
}

/**
 * The headers DNA's relay gets: the visitor's own, without the site's credentials, framing headers, names never
 * forwarded or the site keeps back, or anything claiming to be ours; then ours, set by the adapter alone.
 */
export function relayRequestHeaders(
  request: Request,
  endpoint: RelayEndpoint,
  target: RelayTarget,
  ip?: string
): Headers {
  const carries = carriesSiteCredentials(target, endpoint);
  const headers = visitorHeaders(request.headers, endpoint.exclude, carries);
  keepCarriedCookies(headers, endpoint.exclude);
  for (const [name, value] of Object.entries(ownCredentialHeaders(request.headers.get('cookie')))) {
    headers.set(name, value);
  }

  if (carries) carryAuthorization(headers, request.headers, endpoint.exclude);

  setRelayHeaders(headers, request, endpoint, target, ip);
  return headers;
}

function visitorHeaders(source: Headers, exclude: ForwardExclusions, carries: boolean): Headers {
  const headers = new Headers();
  source.forEach((value, name) => {
    if (isRelayed(name, exclude, carries)) headers.append(name, value);
  });
  return headers;
}

function isRelayed(name: string, exclude: ForwardExclusions, carries: boolean): boolean {
  if (HOP_BY_HOP_HEADERS.has(name) || exclude.headers.includes(name)) return false;

  if (name.startsWith('x-d3-') || name.startsWith('d3pay-')) return false;

  if (SITE_CREDENTIALS.has(name)) return carries;

  return !NEVER_FORWARDED_HEADERS.has(name);
}

function keepCarriedCookies(headers: Headers, exclude: ForwardExclusions): void {
  const cookie = headers.get('cookie');
  const carried = cookie === null ? null : carriedCookie(cookie, exclude);
  if (carried === null) headers.delete('cookie');
  else headers.set('cookie', carried);
}

/** The relay's own Authorization is the adapter key, so a carried one travels under a name only we set. */
function carryAuthorization(headers: Headers, source: Headers, exclude: ForwardExclusions): void {
  const visitorAuthorization = source.get('authorization');
  if (visitorAuthorization !== null && !exclude.headers.includes('authorization')) {
    headers.set('x-d3-carry-authorization', visitorAuthorization);
  }
}

function setRelayHeaders(
  headers: Headers,
  request: Request,
  endpoint: RelayEndpoint,
  target: RelayTarget,
  ip: string | undefined
): void {
  const url = new URL(request.url);
  if (endpoint.bearer) headers.set('authorization', `Bearer ${endpoint.bearer}`);
  else headers.delete('authorization');
  headers.set('x-d3-relay-service', target.to);
  headers.set('x-d3-method', request.method);
  headers.set('x-d3-host', url.host);
  headers.set('x-d3-uri', url.pathname + url.search);
  if (ip) headers.set('x-d3-real-ip', ip);
}

/** The cookies a carry sends: never ours, which travel as their headers, nor one the site keeps back. */
export function carriedCookie(cookieHeader: string, exclude: ForwardExclusions): string | null {
  return cookieHeaderWithout(stripOwnCookies(cookieHeader) ?? '', (name) => exclude.cookies.includes(name));
}

/** Both locks open: DNA asked for `carry: "all"` and the site's setting allows it. */
export function carriesSiteCredentials(target: RelayTarget, endpoint: RelayEndpoint): boolean {
  return target.carry === 'all' && endpoint.carryAllowed;
}

/** Whether a failed relay may fall back to the origin: only a request whose body was never sent. */
export function canFallBackToOrigin(method: string, target: RelayTarget): boolean {
  return target.onFail === 'origin' && (method === 'GET' || method === 'HEAD');
}

/**
 * The forward-auth answer that relays. Its status is what a build that cannot relay does: a 200 pass serves the
 * origin, as for any step it cannot run, and a `must` step's 502 is returned as it came. A relay that fails falls back
 * to the origin only under `x-d3-relay-fallback: origin`.
 */
export function forwardAuthRelayAnswer(
  method: string,
  target: RelayTarget & { must?: boolean },
  payment: PaymentInstruction | undefined
): Response {
  const answer = target.must
    ? failClosedResponse('step_unavailable')
    : new Response(null, { status: 200, headers: { 'x-d3-edge': 'pass' } });
  for (const [name, value] of Object.entries(forwardAuthPaymentHeaders(payment))) {
    if (!answer.headers.has(name)) answer.headers.set(name, value);
  }

  answer.headers.set(FORWARD_AUTH_RELAY_HEADER, target.to);
  if (!target.must && canFallBackToOrigin(method, target)) {
    answer.headers.set(FORWARD_AUTH_RELAY_FALLBACK_HEADER, 'origin');
  }

  return answer;
}

/** Sends the request to DNA's relay and streams the answer back; the origin is not called. */
export async function relayToDna(
  request: Request,
  endpoint: RelayEndpoint,
  target: RelayTarget,
  { ip, fetchImpl = fetch }: RelayOptions = {}
): Promise<RelayOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), target.budgetMs ?? RELAY_BUDGET_MS.default);
  try {
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
    const response = await fetchImpl(endpoint.url, {
      method: request.method,
      headers: relayRequestHeaders(request, endpoint, target, ip),
      body: hasBody ? request.body : null,
      redirect: 'manual',
      signal: controller.signal,
      ...(hasBody ? { duplex: 'half' } : {}),
    } as RequestInit);
    return relayOutcomeOf(response);
  } catch {
    return { kind: 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

export interface HostRelay {
  /** Null when this build cannot relay: every relay is then a failed one. */
  at: RelayEndpoint | null;
  profiles: Pick<ProfileStore, 'takeFromDecision' | 'pauseRelays'>;
  host: string;
  ip?: string;
  fetchImpl?: typeof fetch;
  notServed?: (to: string, outcome: 'declined' | 'failed') => void;
}

/**
 * Relays in place of the origin and keeps the host's profile in step: a declined relay drops the profile that asked
 * for it, and a failed one pauses the host's relay rules.
 */
export async function relayForHost(
  request: Request,
  target: RelayTarget,
  relay: HostRelay
): Promise<RelayOutcome> {
  if (relay.at === null) return { kind: 'failed' };

  const outcome = await relayToDna(request, relay.at, target, { ip: relay.ip, fetchImpl: relay.fetchImpl });
  if (outcome.kind === 'declined') relay.profiles.takeFromDecision(relay.host, null, Date.now());
  else if (outcome.kind === 'failed') relay.profiles.pauseRelays(relay.host, Date.now());

  return outcome;
}

/** `relayForHost`'s answer when DNA served it, or null. */
export async function servedByRelay(
  request: Request,
  target: RelayTarget,
  relay: HostRelay
): Promise<Response | null> {
  const outcome = await relayForHost(request, target, relay);
  if (outcome.kind === 'served') return outcome.response;

  relay.notServed?.(target.to, outcome.kind);
  return null;
}

/** A served answer, minus hop-by-hop headers and our marker; a declined or unmarked one is never shown. */
export function relayOutcomeOf(response: Response): RelayOutcome {
  const marker = response.headers.get(RELAY_HEADER);
  if (marker !== 'served') {
    void response.body?.cancel().catch(() => undefined);
    return marker === 'declined' ? { kind: 'declined' } : { kind: 'failed' };
  }

  const headers = new Headers();
  response.headers.forEach((value, name) => {
    if (!HOP_BY_HOP_HEADERS.has(name) && name !== RELAY_HEADER) headers.append(name, value);
  });
  headers.set('x-d3-edge', 'relay');
  return {
    kind: 'served',
    response: new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  };
}

export function relayUnavailableResponse(payment: PaymentInstruction | undefined): Response {
  return withPaymentHeaders(failClosedResponse('relay_unavailable'), payment);
}
