import { isNamespaceCookie, isNamespaceParam } from '../namespace';
import { cookiesOf } from '../pay-session';
import type { PathTest, Profile, ProfileRule, RequestMatch, ValueTest } from '../types';
import type { ForwardExclusions } from './forward-all';

/** What a profile rule can read of a request. `path` is null when the worker might read it another way. */
export interface RequestFacts {
  path: string | null;
  method: string;
  headers: Headers;
  query: URLSearchParams;
  cookies: ReadonlyMap<string, string>;
  exclude: ForwardExclusions;
}

export type LocalOutcome =
  { kind: 'block'; ruleId: string } | { kind: 'sample'; ruleId: string; rate: number } | { kind: 'none' };

export interface LocalRuleSwitches {
  /** False under `DNA_LOCAL_RULES=false`: block rules are skipped and every such request takes the call. */
  blocks: boolean;
  /** False when the site set its own sample rate, which then wins over every sample rule. */
  sampling: boolean;
}

// DNA must always reach its own paths, and a certificate renewal must always reach the origin.
const EXEMPT_PREFIXES = ['/.well-known/d3', '/.well-known/acme-challenge', '/.well-known/pki-validation'];

export function requestFacts(request: Request, exclude: ForwardExclusions): RequestFacts {
  const url = new URL(request.url);
  return {
    path: canonicalLocalPath(url.pathname),
    method: request.method.toUpperCase(),
    headers: request.headers,
    query: url.searchParams,
    cookies: firstOfEachCookie(request.headers.get('cookie')),
    exclude,
  };
}

/**
 * The worker's canonical path, or null. Every path the worker would decode, refuse or read two ways is null here,
 * so a local rule can match less than the worker's rule and never more.
 */
export function canonicalLocalPath(pathname: string): string | null {
  if (!pathname.startsWith('/') || !/^[\x21-\x7e]*$/.test(pathname) || /[%\\;#?]/.test(pathname)) return null;

  const segments: string[] = [];
  for (const segment of pathname.split('/')) {
    if (segment === '' || segment === '.') continue;

    if (segment === '..') segments.pop();
    else segments.push(segment);
  }

  return '/' + segments.join('/');
}

export function localOutcome(
  profile: Profile,
  facts: RequestFacts,
  switches: LocalRuleSwitches
): LocalOutcome {
  if (facts.path === null || isExemptPath(facts.path)) return { kind: 'none' };

  for (const rule of profile.rules) {
    if (!isSwitchedOn(rule, switches) || !matchesRequest(rule.match, facts)) continue;

    return rule.then === 'block'
      ? { kind: 'block', ruleId: rule.id }
      : { kind: 'sample', ruleId: rule.id, rate: rule.rate };
  }

  return { kind: 'none' };
}

export function isExemptPath(path: string): boolean {
  return EXEMPT_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix + '/'));
}

function isSwitchedOn(rule: ProfileRule, switches: LocalRuleSwitches): boolean {
  return rule.then === 'block' ? switches.blocks : switches.sampling;
}

export function matchesRequest(match: RequestMatch, facts: RequestFacts): boolean {
  if (match.path !== undefined && (facts.path === null || !pathHolds(match.path, facts.path))) return false;

  if (match.method !== undefined && !match.method.includes(facts.method)) return false;

  for (const [name, test] of Object.entries(match.header ?? {})) {
    if (facts.exclude.headers.includes(name)) return false;

    const value = facts.headers.get(name);
    if (!valueHolds(test, value === null ? [] : [value])) return false;
  }

  for (const [name, test] of Object.entries(match.query ?? {})) {
    if (isNamespaceParam(name)) return false;

    if (!valueHolds(test, facts.query.getAll(name))) return false;
  }

  for (const [name, test] of Object.entries(match.cookie ?? {})) {
    if (isNamespaceCookie(name) || facts.exclude.cookies.includes(name)) return false;

    const value = facts.cookies.get(name);
    if (!valueHolds(test, value === undefined ? [] : [value])) return false;
  }

  return true;
}

function pathHolds(test: PathTest, path: string): boolean {
  switch (test.op) {
    case 'exact':
      return path === test.value;
    case 'prefix':
      return test.value === '/' || path === test.value || path.startsWith(test.value + '/');
    case 'ends-with':
      return path.endsWith(test.value);
    case 'contains':
      return path.includes(test.value);
  }
}

/** Any present value satisfying the test is enough, as in the worker; `not-exists` holds only on none. */
function valueHolds(test: ValueTest, present: readonly string[]): boolean {
  switch (test.op) {
    case 'exists':
      return present.length > 0;
    case 'not-exists':
      return present.length === 0;
    case 'in':
      return present.some((value) => test.values.includes(value));
    case 'is':
      return present.some((value) => value === test.value);
    case 'starts-with':
      return present.some((value) => value.startsWith(test.value));
    case 'ends-with':
      return present.some((value) => value.endsWith(test.value));
    case 'contains':
      return present.some((value) => value.includes(test.value));
  }
}

/** The first of a repeated name, as forwarding to the worker reads it. */
function firstOfEachCookie(header: string | null): ReadonlyMap<string, string> {
  const cookies = new Map<string, string>();
  for (const [name, value] of cookiesOf(header)) {
    if (!cookies.has(name)) cookies.set(name, value);
  }

  return cookies;
}
