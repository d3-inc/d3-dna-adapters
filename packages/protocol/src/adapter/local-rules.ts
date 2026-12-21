import { isNamespaceCookie, isNamespaceParam } from '../namespace';
import { cookiesOf } from '../pay-session';
import type { PathTest, Profile, ProfileRule, RelayTarget, RequestMatch, ValueTest } from '../types';
import type { ForwardExclusions } from './forward-all';
import { FORWARDED_MAX_NAMES } from './forwarding.constants';

/** What a profile rule can read of a request. `path` is null when the worker might read it another way. */
export interface RequestFacts {
  path: string | null;
  method: string;
  headers: Headers;
  query: URLSearchParams;
  cookies: ReadonlyMap<string, string>;
  exclude: ForwardExclusions;
  /** Few enough names that forwarding drops none unnamed, so an absent one is known to be absent. */
  absenceKnown: { headers: boolean; cookies: boolean };
}

export type LocalOutcome =
  | { kind: 'block'; ruleId: string }
  | { kind: 'sample'; ruleId: string; rate: number }
  | { kind: 'relay'; ruleId: string; target: RelayTarget }
  | { kind: 'none' };

export interface LocalRuleSwitches {
  /** False under `DNA_LOCAL_RULES=false`: block rules are skipped and every such request takes the call. */
  blocks: boolean;
  /** The rate the site set itself, or null. A sample rule then applies only where it raises that rate. */
  siteSampleRate: number | null;
  /** False under `DNA_RELAY=false`: relay rules are skipped and such a request takes the call. */
  relays: boolean;
}

// The worker's own well-known pages, which its rules can exempt: no local rule may answer for them.
const EXEMPT_PATHS = [
  '/robots.txt',
  '/llms.txt',
  '/llms-full.txt',
  '/favicon.ico',
  '/manifest.json',
  '/site.webmanifest',
  '/ads.txt',
  '/app-ads.txt',
  '/security.txt',
  '/humans.txt',
];
const EXEMPT_PATTERNS = [/^\/sitemap[^/]*\.xml$/, /^\/apple-touch-icon[^/]*\.png$/];

export function requestFacts(request: Request, exclude: ForwardExclusions): RequestFacts {
  const url = new URL(request.url);
  const cookies = firstOfEachCookie(request.headers.get('cookie'));
  const headerCount = Array.from(request.headers.keys()).length;
  return {
    path: canonicalLocalPath(url.pathname),
    method: request.method,
    headers: request.headers,
    query: url.searchParams,
    cookies,
    exclude,
    absenceKnown: {
      headers: headerCount <= FORWARDED_MAX_NAMES && exclude.headers.length <= FORWARDED_MAX_NAMES,
      cookies: cookies.size <= FORWARDED_MAX_NAMES && exclude.cookies.length <= FORWARDED_MAX_NAMES,
    },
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
  if (facts.path === null) return unreadablePathOutcome(profile, facts, switches);

  if (isExemptPath(facts.path)) return { kind: 'none' };

  for (const rule of profile.rules) {
    if (!isSwitchedOn(rule, switches) || !matchesRequest(rule.match, facts)) continue;

    if (rule.then === 'block') return { kind: 'block', ruleId: rule.id };

    if (rule.then === 'relay') {
      const { id, then: _then, match: _match, ...target } = rule;
      return { kind: 'relay', ruleId: id, target };
    }

    return { kind: 'sample', ruleId: rule.id, rate: rule.rate };
  }

  return { kind: 'none' };
}

/**
 * A path no rule can read may be a priced path written another way (`/premium/%61`), so it is drawn at the highest
 * rate a sample rule could give it: one with a path test, or one whose other tests hold. Nothing else applies.
 */
function unreadablePathOutcome(
  profile: Profile,
  facts: RequestFacts,
  switches: LocalRuleSwitches
): LocalOutcome {
  let highest: Extract<ProfileRule, { then: 'sample' }> | null = null;
  for (const rule of profile.rules) {
    if (rule.then !== 'sample' || !isSwitchedOn(rule, switches)) continue;

    if (rule.match.path === undefined && !matchesRequest(rule.match, facts)) continue;

    if (highest === null || rule.rate > highest.rate) highest = rule;
  }

  return highest === null ? { kind: 'none' } : { kind: 'sample', ruleId: highest.id, rate: highest.rate };
}

/** DNA's paths, certificate renewals and every other well-known page always reach the call. */
export function isExemptPath(path: string): boolean {
  if (path === '/.well-known' || path.startsWith('/.well-known/')) return true;

  return EXEMPT_PATHS.includes(path) || EXEMPT_PATTERNS.some((pattern) => pattern.test(path));
}

function isSwitchedOn(rule: ProfileRule, switches: LocalRuleSwitches): boolean {
  if (rule.then === 'block') return switches.blocks;

  if (rule.then === 'relay') return switches.relays;

  return switches.siteSampleRate === null || rule.rate > switches.siteSampleRate;
}

export function matchesRequest(match: RequestMatch, facts: RequestFacts): boolean {
  if (match.path !== undefined && (facts.path === null || !pathHolds(match.path, facts.path))) return false;

  if (match.method !== undefined && !match.method.includes(facts.method)) return false;

  for (const [name, test] of Object.entries(match.header ?? {})) {
    if (facts.exclude.headers.includes(name)) return false;

    if (test.op === 'absent' && !facts.absenceKnown.headers) return false;

    const value = facts.headers.get(name);
    if (!valueHolds(test, value === null ? [] : [value])) return false;
  }

  for (const [name, test] of Object.entries(match.query ?? {})) {
    if (isNamespaceParam(name)) return false;

    if (!valueHolds(test, facts.query.getAll(name))) return false;
  }

  for (const [name, test] of Object.entries(match.cookie ?? {})) {
    if (isNamespaceCookie(name) || facts.exclude.cookies.includes(name)) return false;

    if (test.op === 'absent' && !facts.absenceKnown.cookies) return false;

    const value = facts.cookies.get(name);
    // The worker compares the decoded value, so an escape could make the two disagree.
    if (value?.includes('%')) return false;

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
    case 'suffix':
      return path.endsWith(test.value);
    case 'contains':
      return path.includes(test.value);
  }
}

/** Any present value satisfying the test is enough, as in the worker; `absent` holds only on none. */
function valueHolds(test: ValueTest, present: readonly string[]): boolean {
  switch (test.op) {
    case 'present':
      return present.length > 0;
    case 'absent':
      return present.length === 0;
    case 'in':
      return present.some((value) => test.values.includes(value));
    case 'exact':
      return present.some((value) => value === test.value);
    case 'prefix':
      return present.some((value) => value.startsWith(test.value));
    case 'suffix':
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
