import {
  PAY_SESSION_COOKIE,
  PAY_SESSION_HEADER,
  PAY_SESSION_MAX_LENGTH,
  PERSON_PASS_COOKIE,
  PERSON_PASS_HEADER,
  PERSON_PASS_MAX_LENGTH,
  stripOwnCookies,
} from '../pay-session';
import type { RelayTarget } from '../types';
import { forwardCookie } from './extract';
import type { ForwardExclusions } from './forward-all';
import { NEVER_FORWARDED_HEADERS } from './forwarding.constants';
import { stepUnavailableResponse } from './plan';
import type { ProfileStore } from './profile-store';
import { RELAY_BUDGET_MS } from './relay-target';

export const RELAY_PATH = '/v1/relay';

/** The endpoint marks an answer it means the visitor to see; anything else is an error of the relay itself. */
export const RELAY_HEADER = 'x-d3-relay';

/** Names the service on a forward-auth answer that relays; a build that cannot relay never reads it. */
export const FORWARD_AUTH_RELAY_HEADER = 'x-d3-relay-to';

/** On a forward-auth answer that relays: a failed relay may serve the origin. Absent, it answers 502. */
export const FORWARD_AUTH_RELAY_FALLBACK_HEADER = 'x-d3-relay-fallback';

const HOP_BY_HOP = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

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

/** `/v1/relay` beside the decision URL the adapter already calls, over HTTPS only; null when relay is switched off. */
export function relayEndpoint(
  decisionUrl: string,
  bearer: string | undefined,
  exclude: ForwardExclusions,
  enabled: boolean,
  carryAllowed = false
): RelayEndpoint | null {
  if (!enabled) return null;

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
  const url = new URL(request.url);
  const carries = carriesSiteCredentials(target, endpoint);
  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (isRelayed(name, endpoint.exclude, carries)) headers.append(name, value);
  });
  const siteCookies = headers.has('cookie') ? carriedCookie(headers.get('cookie')!, endpoint.exclude) : null;
  if (siteCookies === null) headers.delete('cookie');
  else headers.set('cookie', siteCookies);

  const cookies: Record<string, string> = {};
  const cookie = request.headers.get('cookie');
  forwardCookie(cookies, cookie, PAY_SESSION_COOKIE, PAY_SESSION_HEADER, PAY_SESSION_MAX_LENGTH);
  forwardCookie(cookies, cookie, PERSON_PASS_COOKIE, PERSON_PASS_HEADER, PERSON_PASS_MAX_LENGTH);
  for (const [name, value] of Object.entries(cookies)) headers.set(name, value);

  // The relay's own Authorization is the adapter key, so a carried one travels under a name only we set.
  const visitorAuthorization = request.headers.get('authorization');
  if (carries && visitorAuthorization !== null && !endpoint.exclude.headers.includes('authorization')) {
    headers.set('x-d3-carry-authorization', visitorAuthorization);
  }

  if (endpoint.bearer) headers.set('authorization', `Bearer ${endpoint.bearer}`);
  else headers.delete('authorization');
  headers.set('x-d3-relay-service', target.to);
  headers.set('x-d3-method', request.method);
  headers.set('x-d3-host', url.host);
  headers.set('x-d3-uri', url.pathname + url.search);
  if (ip) headers.set('x-d3-real-ip', ip);

  return headers;
}

/** The cookies a carry sends: never ours, which travel as their headers, nor one the site keeps back. */
export function carriedCookie(cookieHeader: string, exclude: ForwardExclusions): string | null {
  const kept = (stripOwnCookies(cookieHeader) ?? '')
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.length > 0 && !exclude.cookies.includes(pair.split('=')[0].trim()));
  return kept.length > 0 ? kept.join('; ') : null;
}

/** Both locks open: DNA asked for `carry: "all"` and the site's setting allows it. */
export function carriesSiteCredentials(target: RelayTarget, endpoint: RelayEndpoint): boolean {
  return target.carry === 'all' && endpoint.carryAllowed;
}

export function isRelayed(name: string, exclude: ForwardExclusions, carries = false): boolean {
  return (
    !HOP_BY_HOP.has(name) &&
    (carries || !SITE_CREDENTIALS.has(name)) &&
    (SITE_CREDENTIALS.has(name) || !NEVER_FORWARDED_HEADERS.has(name)) &&
    !name.startsWith('x-d3-') &&
    !name.startsWith('d3pay-') &&
    !exclude.headers.includes(name)
  );
}

/** Whether a failed relay may fall back to the origin: only a request whose body was never sent. */
export function canFallBackToOrigin(request: Request, target: RelayTarget): boolean {
  return fallsBackToOrigin(request.method, target);
}

function fallsBackToOrigin(method: string, target: RelayTarget): boolean {
  return target.onFail === 'origin' && (method === 'GET' || method === 'HEAD');
}

/**
 * The forward-auth answer that relays. Its status is what a build that cannot relay does: a 200 pass serves the
 * origin, as for any step it cannot run, and a `must` step's 502 is returned as it came. A relay that fails falls back
 * to the origin only under `x-d3-relay-fallback: origin`.
 */
export function forwardAuthRelayAnswer(method: string, target: RelayTarget & { must?: boolean }): Response {
  const answer = target.must
    ? stepUnavailableResponse()
    : new Response(null, { status: 200, headers: { 'x-d3-edge': 'pass' } });
  answer.headers.set(FORWARD_AUTH_RELAY_HEADER, target.to);
  if (!target.must && fallsBackToOrigin(method, target)) {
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

/** A served answer, minus hop-by-hop headers and our marker; a declined or unmarked one is never shown. */
export function relayOutcomeOf(response: Response): RelayOutcome {
  const marker = response.headers.get(RELAY_HEADER);
  if (marker !== 'served') {
    void response.body?.cancel().catch(() => undefined);
    return marker === 'declined' ? { kind: 'declined' } : { kind: 'failed' };
  }

  const headers = new Headers();
  response.headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name) && name !== RELAY_HEADER) headers.append(name, value);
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

export function relayUnavailableResponse(): Response {
  return new Response(JSON.stringify({ error: 'relay_unavailable' }), {
    status: 502,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-d3-edge': 'fail-closed',
    },
  });
}
