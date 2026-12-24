import { isNamespaceCookie, isNamespaceParam } from '../namespace';
import { RESERVED_COOKIES } from '../pay-session';
import type {
  NamedValues,
  PathTest,
  Profile,
  ProfileRule,
  RequestMatch,
  StandingSteps,
  ValueTest,
} from '../types';
import { DNA_CREDENTIAL_HEADERS } from '../x402/payment-header';
import { MCP_METHOD_HEADER, MCP_NAME_HEADER, NEVER_FORWARDED_HEADERS } from './forwarding.constants';
import {
  COOKIE_NAME,
  fitsJsonBytes,
  hasOnly,
  HEADER_NAME,
  isRecord,
  parseBoundedList,
  QUERY_NAME,
} from './parse.utils';
import { hasUnreadRequiredStep, readResponseStep } from './plan';
import { parseRelayTarget } from './relay-target';
import { SAMPLE_RATE_MAX_DENOMINATOR } from './settings.utils';

export const PROFILE_LIMITS = {
  /** Serialized size, so one profile never costs a host more than this in memory. */
  bytes: 16_384,
  rules: 64,
  defaultTtlSeconds: 300,
  maxTtlSeconds: 3600,
  namesPerKind: 16,
  methods: 16,
  inValues: 32,
  valueLength: 1024,
  nameLength: 256,
  credentials: 8,
  sendBody: 8,
  /** Names of each kind. */
  sendValues: 32,
  standing: 8,
  standingSteps: 16,
  /** Each budget the profile may ask for; a larger one refuses the profile. */
  budgetMaxMs: 600_000,
} as const;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

// Names the worker never reads, or reads with a value the adapter put there: a rule on one could match locally only.
const UNREADABLE_HEADERS: ReadonlySet<string> = new Set([
  ...NEVER_FORWARDED_HEADERS,
  ...DNA_CREDENTIAL_HEADERS,
  'content-digest',
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
  'd3-visitor',
]);
// Sent by nearly every client, so a credential named after one would make every request pay and fail closed.
const EVERYDAY_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'connection',
  'content-length',
  'content-type',
  'dnt',
  'forwarded',
  'origin',
  'pragma',
  'priority',
  'referer',
  'te',
  'true-client-ip',
  'upgrade-insecure-requests',
  'user-agent',
  'via',
  'x-real-ip',
]);
const EVERYDAY_HEADER_PREFIXES = ['sec-', 'x-forwarded-', 'cf-', 'x-vercel-'];
const METHOD = /^[A-Z]{1,16}$/;
const COMPARE_OPS = ['exact', 'prefix', 'suffix', 'contains'] as const;

type NameCheck = (name: string) => boolean;

/** Each kind's names as the worker can read them. A header name in capitals would never match, so it is refused. */
const NAME_CHECKS: Record<'header' | 'query' | 'cookie', NameCheck> = {
  header: isReadableHeader,
  query: (name) => QUERY_NAME.test(name) && !/[%+&=;#]/.test(name) && !isNamespaceParam(name),
  cookie: isReadableCookie,
};

export function isReadableHeader(name: string): boolean {
  return HEADER_NAME.test(name) && !UNREADABLE_HEADERS.has(name);
}

export function isReadableCookie(name: string): boolean {
  return COOKIE_NAME.test(name) && !RESERVED_COOKIES.includes(name) && !isNamespaceCookie(name);
}

export interface ProfileReading {
  /**
   * False for a build without the `standing` mechanism: it never reads the field. Standing steps change no rule and
   * no draw, so ignoring them costs the edit alone, where refusing the profile would cost its rate-1 rules.
   */
  standing: boolean;
}

/**
 * The profile a decision carried, or null when any field this build knows is not exactly what it understands: one
 * dropped rule could be the rate-1 rule that keeps a priced path out of the draw. A field it does not know is ignored.
 */
export function parseProfile(raw: unknown, reading: ProfileReading = { standing: true }): Profile | null {
  if (!isRecord(raw) || !fitsJsonBytes(raw, PROFILE_LIMITS.bytes)) return null;

  if (typeof raw.id !== 'string' || !ID.test(raw.id)) return null;

  const ttlSeconds = raw.ttlSeconds === undefined ? PROFILE_LIMITS.defaultTtlSeconds : raw.ttlSeconds;
  if (!isWholeNumber(ttlSeconds, 1, PROFILE_LIMITS.maxTtlSeconds)) return null;

  const rules = parseBoundedList(raw.rules, { min: 0, max: PROFILE_LIMITS.rules }, parseRule);
  if (rules === null) return null;

  const budgets = parseBudgets(raw.budgets);
  if (budgets === null) return null;

  const credentials = parseList(raw.credentials, PROFILE_LIMITS.credentials, parseCredential);
  if (credentials === null) return null;

  const sendBody = parseList(raw.sendBody, PROFILE_LIMITS.sendBody, parsePathedMatch);
  if (sendBody === null) return null;

  const sendValues = parseSendValues(raw.sendValues);
  if (sendValues === null) return null;

  const standing = reading.standing
    ? parseList(raw.standing, PROFILE_LIMITS.standing, parseStanding)
    : undefined;
  if (standing === null) return null;

  return {
    id: raw.id,
    ttlSeconds,
    rules,
    ...(budgets === undefined ? {} : { budgets }),
    ...(credentials === undefined ? {} : { credentials }),
    ...(sendBody === undefined ? {} : { sendBody }),
    ...(sendValues === undefined ? {} : { sendValues }),
    ...(standing === undefined ? {} : { standing }),
  };
}

/** Steps for every matching request that reaches the origin. An unreadable required one would answer 502 on every page. */
function parseStanding(raw: unknown): StandingSteps | null {
  if (!isRecord(raw) || !hasOnly(raw, ['match', 'response'])) return null;

  const match = parseMatch(raw.match);
  const steps = parseList(raw.response, PROFILE_LIMITS.standingSteps, readResponseStep);
  if (match === null || steps === null || steps === undefined || hasUnreadRequiredStep(steps)) return null;

  return { match, response: steps };
}

function parseSendValues(raw: unknown): Partial<NamedValues> | null | undefined {
  if (raw === undefined) return undefined;

  if (!isRecord(raw) || !hasOnly(raw, ['headers', 'cookies'])) return null;

  const headers = parseList(raw.headers, PROFILE_LIMITS.sendValues, nameThat(isReadableHeader));
  const cookies = parseList(raw.cookies, PROFILE_LIMITS.sendValues, nameThat(isReadableCookie));
  if (headers === null || cookies === null) return null;

  if (headers === undefined && cookies === undefined) return null;

  return { ...(headers === undefined ? {} : { headers }), ...(cookies === undefined ? {} : { cookies }) };
}

function nameThat(isReadable: NameCheck): (name: unknown) => string | null {
  return (name) => (typeof name === 'string' && isReadable(name) ? name : null);
}

/** An optional list: absent, or one to `max` entries. */
function parseList<T>(
  raw: unknown,
  max: number,
  parseOne: (entry: unknown) => T | null
): T[] | null | undefined {
  return raw === undefined ? undefined : parseBoundedList(raw, { min: 1, max }, parseOne);
}

/** Exactly one present-style test on one header or cookie: a credential is something a request carries. */
function parseCredential(raw: unknown): RequestMatch | null {
  if (!isRecord(raw) || !hasOnly(raw, ['header', 'cookie']) || Object.keys(raw).length !== 1) return null;

  const match = parseMatch(raw);
  if (match === null) return null;

  const tests = Object.entries(match.header ?? match.cookie ?? {});
  if (tests.length !== 1) return null;

  const [name, test] = tests[0];
  if (test.op === 'absent') return null;

  return match.header !== undefined && isEverydayHeader(name) ? null : match;
}

export function isEverydayHeader(name: string): boolean {
  return EVERYDAY_HEADERS.has(name) || EVERYDAY_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function parsePathedMatch(raw: unknown): RequestMatch | null {
  const match = parseMatch(raw);
  return match !== null && namesPaths(match) ? match : null;
}

function parseRule(raw: unknown): ProfileRule | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !ID.test(raw.id)) return null;

  const match = parseMatch(raw.match);
  if (match === null) return null;

  if (raw.then === 'block') {
    if (!hasOnly(raw, ['id', 'then', 'match']) || !namesPaths(match)) return null;

    return { id: raw.id, then: 'block', match };
  }

  if (raw.then === 'relay') {
    if (!hasOnly(raw, ['id', 'then', 'to', 'budgetMs', 'onFail', 'carry', 'match']) || !namesPaths(match)) {
      return null;
    }

    const target = parseRelayTarget(raw);
    return target === null ? null : { id: raw.id, then: 'relay', match, ...target };
  }

  if (raw.then === 'sample') {
    if (!hasOnly(raw, ['id', 'then', 'rate', 'match'])) return null;

    const rate = sampleRateOf(raw.rate);
    return rate === null ? null : { id: raw.id, then: 'sample', rate, match };
  }

  return null;
}

/** A block or relay on every path would take the site down, and `sendBody` on every path would send every upload. */
function namesPaths({ path }: RequestMatch): boolean {
  if (path === undefined) return false;

  return path.op === 'prefix' ? path.value !== '/' : path.op === 'exact' || path.value !== '/';
}

/** 1/n from 1/1 to 1/1000, as `DNA_SAMPLE_RATE` reads, because the worker counts each call a whole number of times. */
export function sampleRateOf(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 1) return null;

  const n = Math.round(1 / raw);
  return n >= 1 && n <= SAMPLE_RATE_MAX_DENOMINATOR && 1 / n === raw ? raw : null;
}

function parseMatch(raw: unknown): RequestMatch | null {
  if (!isRecord(raw) || !hasOnly(raw, ['path', 'method', 'header', 'query', 'cookie'])) return null;

  const match: RequestMatch = {};
  if (raw.path !== undefined) {
    const path = parsePathTest(raw.path);
    if (path === null) return null;

    match.path = path;
  }

  if (raw.method !== undefined) {
    const methods = parseMethods(raw.method);
    if (methods === null) return null;

    match.method = methods;
  }

  for (const kind of ['header', 'query', 'cookie'] as const) {
    if (raw[kind] === undefined) continue;

    const tests = parseNamedTests(raw[kind], NAME_CHECKS[kind]);
    if (tests === null) return null;

    match[kind] = tests;
  }

  return match;
}

function parsePathTest(raw: unknown): PathTest | null {
  if (!isRecord(raw) || !hasOnly(raw, ['op', 'value'])) return null;

  if (!isCompareOp(raw.op) || !isTestValue(raw.value)) return null;

  const { op } = raw;
  if ((op === 'exact' || op === 'prefix') && !raw.value.startsWith('/')) return null;

  return { op, value: raw.value };
}

function isCompareOp(value: unknown): value is PathTest['op'] {
  return (COMPARE_OPS as readonly unknown[]).includes(value);
}

function parseMethods(raw: unknown): string[] | null {
  return parseBoundedList(raw, { min: 1, max: PROFILE_LIMITS.methods }, (method) =>
    typeof method === 'string' && METHOD.test(method) ? method : null
  );
}

function parseNamedTests(raw: unknown, nameIsReadable: NameCheck): Record<string, ValueTest> | null {
  if (!isRecord(raw)) return null;

  const names = Object.keys(raw);
  if (names.length === 0 || names.length > PROFILE_LIMITS.namesPerKind) return null;

  const tests: Array<[string, ValueTest]> = [];
  for (const name of names) {
    if (name.length > PROFILE_LIMITS.nameLength || !nameIsReadable(name)) return null;

    const test = parseValueTest(raw[name]);
    if (test === null) return null;

    tests.push([name, test]);
  }

  // `fromEntries` keeps a `__proto__` name as a test; an assignment would set the prototype and lose it.
  return Object.fromEntries(tests);
}

function parseValueTest(raw: unknown): ValueTest | null {
  if (!isRecord(raw)) return null;

  if (raw.op === 'present' || raw.op === 'absent') return hasOnly(raw, ['op']) ? { op: raw.op } : null;

  if (raw.op === 'in') {
    if (!hasOnly(raw, ['op', 'values'])) return null;

    const values = parseBoundedList(raw.values, { min: 1, max: PROFILE_LIMITS.inValues }, (value) =>
      isTestValue(value) ? value : null
    );
    return values === null ? null : { op: 'in', values };
  }

  if (!isCompareOp(raw.op) || !hasOnly(raw, ['op', 'value'])) return null;

  return isTestValue(raw.value) ? { op: raw.op, value: raw.value } : null;
}

function parseBudgets(raw: unknown): Profile['budgets'] | null | undefined {
  if (raw === undefined) return undefined;

  if (!isRecord(raw) || !hasOnly(raw, ['decisionMs', 'payingMs'])) return null;

  for (const value of [raw.decisionMs, raw.payingMs]) {
    if (value !== undefined && !isWholeNumber(value, 1, PROFILE_LIMITS.budgetMaxMs)) return null;
  }

  return {
    ...(raw.decisionMs === undefined ? {} : { decisionMs: raw.decisionMs as number }),
    ...(raw.payingMs === undefined ? {} : { payingMs: raw.payingMs as number }),
  };
}

/** Printable ASCII only: a value a header table could not hold can never be compared like the worker compares it. */
function isTestValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= PROFILE_LIMITS.valueLength &&
    /^[\x20-\x7e]+$/.test(value)
  );
}

function isWholeNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}
