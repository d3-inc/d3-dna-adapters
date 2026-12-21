import { isNamespaceCookie, isNamespaceParam } from '../namespace';
import { RESERVED_COOKIES } from '../pay-session';
import type {
  BodyStep,
  Plan,
  RelayTarget,
  RequestStep,
  ResponseStep,
  StepCondition,
  StepResult,
} from '../types';
import { DNA_CREDENTIAL_HEADERS } from '../x402/payment-header';
import { MCP_METHOD_HEADER, MCP_NAME_HEADER, NEVER_FORWARDED_HEADERS } from './forwarding.constants';
import { isBodyStepName, parseBodyStep } from './body-steps';
import { parseRelayTarget } from './relay-target';

export const PLAN_LIMITS = {
  bytes: 16_384,
  stepsPerPhase: 32,
  valueLength: 4096,
  statuses: 16,
  types: 8,
} as const;

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]{1,256}$/;
const COOKIE_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
const QUERY_NAME = /^[\x21-\x7e]{1,256}$/;
const HEADER_VALUE = /^[\x20-\x7e\t]*$/;
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

const FRAMING_HEADERS = [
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
];

// An instruction must never weaken what the site's own security headers promise, nor touch the body's framing.
const PROTECTED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  ...FRAMING_HEADERS,
  'content-encoding',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'permissions-policy',
  'referrer-policy',
  'set-cookie',
  'strict-transport-security',
  'x-content-type-options',
  'x-frame-options',
  'x-d3-edge',
  // Each sends the visitor somewhere, wipes their storage, or reports their visits to a third party.
  'clear-site-data',
  'content-disposition',
  'content-type',
  'location',
  'nel',
  'refresh',
  'report-to',
  'reporting-endpoints',
]);

// DNA must never hand the origin a credential it made up, nor one the adapter strips or never forwards, nor
// rewrite who the visitor is, where the request came from, or what it asks for.
const PROTECTED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  ...FRAMING_HEADERS,
  ...DNA_CREDENTIAL_HEADERS,
  ...NEVER_FORWARDED_HEADERS,
  'content-digest',
  'content-encoding',
  'content-type',
  'forwarded',
  'true-client-ip',
  'x-http-method',
  'x-http-method-override',
  'x-method-override',
  'x-original-url',
  'x-real-ip',
  'x-rewrite-url',
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
]);
const PROTECTED_REQUEST_PREFIXES = ['cf-', 'x-forwarded-', 'x-middleware-', 'x-vercel-'];

export function isProtectedHeader(phase: 'request' | 'response', name: string): boolean {
  if (name.startsWith('access-control-')) return phase === 'response';

  if (phase === 'response') return PROTECTED_RESPONSE_HEADERS.has(name);

  return (
    PROTECTED_REQUEST_HEADERS.has(name) ||
    PROTECTED_REQUEST_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

type Raw = Record<string, unknown>;

/**
 * The plan a decision carried, `undefined` when it carried none, or null when any part of it is not exactly what
 * this build understands. A plan is all or nothing: a dropped step could be the one marked `must`.
 */
export function parsePlan(raw: unknown): Plan | null | undefined {
  return parsePlanWith(raw, parseBodyStep);
}

/** Reads a body step's fields, or refuses it. */
export type BodyStepReader = (raw: Raw) => BodyStep | null;

/** `parsePlan` for a build that runs no body step and so need not bundle their checks: it only skips one, or answers 502. */
export function parsePlanWith(raw: unknown, parseBody: BodyStepReader): Plan | null | undefined {
  if (raw === undefined) return undefined;

  if (!isRecord(raw) || !hasOnly(raw, ['request', 'response', 'report', 'standing']) || !fits(raw)) {
    return null;
  }

  if (raw.report !== undefined && typeof raw.report !== 'boolean') return null;

  if (raw.standing !== undefined && typeof raw.standing !== 'boolean') return null;

  const request = parseSteps(raw.request, parseRequestStep);
  const response = parseSteps(raw.response, (entry) => parseResponseStepWith(entry, parseBody));
  if (request === null || response === null) return null;

  // A relay replaces the origin, so a step after it in the request phase could never run.
  const relays = request.filter((step) => step.do === 'relay').length;
  if (relays > 1 || (relays === 1 && request[request.length - 1].do !== 'relay')) return null;

  return { request, response, report: raw.report === true, standing: raw.standing !== false };
}

function fits(raw: Raw): boolean {
  try {
    return new TextEncoder().encode(JSON.stringify(raw)).length <= PLAN_LIMITS.bytes;
  } catch {
    return false;
  }
}

function parseSteps<T>(raw: unknown, parseOne: (entry: unknown) => T | null): T[] | null {
  if (raw === undefined) return [];

  if (!Array.isArray(raw) || raw.length > PLAN_LIMITS.stepsPerPhase) return null;

  const steps: T[] = [];
  for (const entry of raw) {
    const step = parseOne(entry);
    if (step === null) return null;

    steps.push(step);
  }

  return steps;
}

function parseRequestStep(raw: unknown): RequestStep | null {
  if (!isRecord(raw) || (raw.must !== undefined && typeof raw.must !== 'boolean')) return null;

  const must = raw.must === true ? { must: true } : {};
  switch (raw.do) {
    case 'cookie.remove':
      return hasOnly(raw, ['do', 'name', 'must']) && isCookieName(raw.name)
        ? { do: 'cookie.remove', name: raw.name, ...must }
        : null;
    case 'query.remove':
      return hasOnly(raw, ['do', 'name', 'must']) && isQueryName(raw.name)
        ? { do: 'query.remove', name: raw.name, ...must }
        : null;
    case 'relay': {
      if (!hasOnly(raw, ['do', 'to', 'budgetMs', 'onFail', 'carry', 'must'])) return null;

      const target = parseRelayTarget(raw);
      return target === null ? null : { do: 'relay', ...target, ...must };
    }

    default:
      return parseHeaderStep(raw, 'request', ['do', 'name', 'value', 'must']);
  }
}

export function parseResponseStep(raw: unknown): ResponseStep | null {
  return parseResponseStepWith(raw, parseBodyStep);
}

function parseResponseStepWith(raw: unknown, parseBody: BodyStepReader): ResponseStep | null {
  if (!isRecord(raw) || (raw.must !== undefined && typeof raw.must !== 'boolean')) return null;

  const when = raw.when === undefined ? undefined : parseCondition(raw.when);
  if (when === null) return null;

  const conditioned = when === undefined ? {} : { when };
  if (raw.do === 'relay') {
    if (!hasOnly(raw, ['do', 'to', 'budgetMs', 'carry', 'must', 'when'])) return null;

    const target = parseRelayTarget(raw);
    return target === null
      ? null
      : { do: 'relay', ...target, ...(raw.must === true ? { must: true } : {}), ...conditioned };
  }

  if (isBodyStepName(raw.do)) {
    const body = parseBody(raw);
    return body === null ? null : { ...body, ...(raw.must === true ? { must: true } : {}), ...conditioned };
  }

  const step = parseHeaderStep(raw, 'response', ['do', 'name', 'value', 'must', 'when']);
  return step === null ? null : { ...step, ...conditioned };
}

function parseHeaderStep(
  raw: Raw,
  phase: 'request' | 'response',
  allowed: readonly string[]
): Extract<RequestStep, { do: `header.${string}` }> | null {
  if (!hasOnly(raw, allowed) || typeof raw.name !== 'string' || !HEADER_NAME.test(raw.name)) return null;

  if (isProtectedHeader(phase, raw.name)) return null;

  const must = raw.must === true ? { must: true } : {};
  if (raw.do === 'header.remove') {
    return raw.value === undefined ? { do: 'header.remove', name: raw.name, ...must } : null;
  }

  if (raw.do !== 'header.set' && raw.do !== 'header.append') return null;

  return isHeaderValue(raw.value) ? { do: raw.do, name: raw.name, value: raw.value, ...must } : null;
}

function parseCondition(raw: unknown): StepCondition | null {
  if (!isRecord(raw) || !hasOnly(raw, ['status', 'type'])) return null;

  const condition: StepCondition = {};
  if (raw.status !== undefined) {
    const statuses = raw.status;
    if (
      !Array.isArray(statuses) ||
      statuses.length === 0 ||
      statuses.length > PLAN_LIMITS.statuses ||
      !statuses.every((status) => Number.isInteger(status) && status >= 100 && status <= 599)
    ) {
      return null;
    }

    condition.status = statuses as number[];
  }

  if (raw.type !== undefined) {
    const types = raw.type;
    if (
      !Array.isArray(types) ||
      types.length === 0 ||
      types.length > PLAN_LIMITS.types ||
      !types.every((type) => typeof type === 'string' && MEDIA_TYPE.test(type))
    ) {
      return null;
    }

    condition.type = types as string[];
  }

  return condition;
}

export interface SteppedRequest {
  request: Request;
  results: StepResult[];
  /** The relay a request phase ends with: the caller sends the edited request there instead of the origin. */
  relay?: PlannedRelay;
}

/** A relay a plan asks for. One marked `must` that is not served answers `step_unavailable`, whatever `onFail` says. */
export interface PlannedRelay extends RelayTarget {
  must: boolean;
  /** The step's place in its phase, for the outcome report. */
  index: number;
}

/** The origin request with every request step applied, in order. Each step's outcome is reported by index. */
export function applyRequestSteps(request: Request, steps: readonly RequestStep[]): SteppedRequest {
  if (steps.length === 0) return { request, results: [] };

  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  let relay: PlannedRelay | undefined;
  for (const step of steps) {
    if (step.do === 'query.remove') removeQueryParam(url, step.name);
    else if (step.do === 'cookie.remove') removeCookie(headers, step.name);
    else if (step.do === 'relay') relay = relayTargetOf(step, steps.indexOf(step));
    else applyHeaderStep(headers, step);
  }

  const results = steps.map((_, index): StepResult => ({ phase: 'request', index, outcome: 'applied' }));
  const edited: Request = new Request(url, new Request(request, { headers }));
  return relay === undefined ? { request: edited, results } : { request: edited, results, relay };
}

/** The first response relay whose `when` holds on the origin's response, which it then replaces. */
export function responseRelayOf(steps: readonly ResponseStep[], response: Response): PlannedRelay | null {
  for (const [index, step] of steps.entries()) {
    if (step.do === 'relay' && conditionHolds(step.when, response)) return relayTargetOf(step, index);
  }

  return null;
}

/** The relay a request phase ends with, read before anything is built from the request. */
export function plannedRequestRelay(steps: readonly RequestStep[]): PlannedRelay | null {
  const last = steps.at(-1);
  return last?.do === 'relay' ? relayTargetOf(last, steps.length - 1) : null;
}

/** The results with one step's outcome replaced, as when a relay that would have applied fails or cannot run. */
export function withStepOutcome(
  results: readonly StepResult[],
  index: number,
  outcome: StepResult['outcome']
): StepResult[] {
  return results.map((result) => (result.index === index ? { ...result, outcome } : result));
}

function relayTargetOf(step: RelayTarget & { must?: boolean }, index: number): PlannedRelay {
  return {
    to: step.to,
    must: step.must === true,
    index,
    ...(step.budgetMs === undefined ? {} : { budgetMs: step.budgetMs }),
    ...(step.onFail === undefined ? {} : { onFail: step.onFail }),
    ...(step.carry === undefined ? {} : { carry: step.carry }),
  };
}

/** The answer to a `must` step this build cannot run: the request never reaches the origin without it. */
export function stepUnavailableResponse(): Response {
  return new Response(JSON.stringify({ error: 'step_unavailable' }), {
    status: 502,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-d3-edge': 'fail-closed',
    },
  });
}

/** One outcome for every step of a phase, as a build reports steps it ran, or could not run, without looking. */
export function uniformResults(
  phase: 'request' | 'response',
  count: number,
  outcome: StepResult['outcome']
): StepResult[] {
  return Array.from({ length: count }, (_, index): StepResult => ({ phase, index, outcome }));
}

export function conditionHolds(when: StepCondition | undefined, response: Response): boolean {
  if (when === undefined) return true;

  if (when.status !== undefined && !when.status.includes(response.status)) return false;

  if (when.type === undefined) return true;

  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  return when.type.includes(type);
}

export function applyHeaderStep(
  headers: Headers,
  step: Extract<RequestStep, { do: `header.${string}` }>
): void {
  if (step.do === 'header.set') headers.set(step.name, step.value);
  else if (step.do === 'header.append') headers.append(step.name, step.value);
  else if (step.do === 'header.remove') headers.delete(step.name);
}

/** Drops each pair with that decoded name and leaves every other byte of the query as the visitor sent it. */
export function removeQueryParam(url: URL, name: string): void {
  const pairs = url.search.slice(1).split('&');
  const kept = pairs.filter((pair) => decodedQueryName(pair) !== name);
  if (kept.length !== pairs.length) url.search = kept.join('&');
}

function decodedQueryName(pair: string): string {
  const raw = pair.split('=')[0].replace(/\+/g, ' ');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function removeCookie(headers: Headers, name: string): void {
  const cookie = headers.get('cookie');
  if (cookie === null) return;

  const kept = cookie
    .split(';')
    .filter((pair) => pair.split('=')[0].trim() !== name)
    .map((pair) => pair.trim())
    .filter((pair) => pair.length > 0);
  if (kept.length === 0) headers.delete('cookie');
  else headers.set('cookie', kept.join('; '));
}

function isCookieName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    COOKIE_NAME.test(value) &&
    !RESERVED_COOKIES.includes(value) &&
    !isNamespaceCookie(value)
  );
}

function isQueryName(value: unknown): value is string {
  return typeof value === 'string' && QUERY_NAME.test(value) && !isNamespaceParam(value);
}

function isHeaderValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= PLAN_LIMITS.valueLength && HEADER_VALUE.test(value);
}

function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnly(raw: Raw, allowed: readonly string[]): boolean {
  return Object.keys(raw).every((key) => allowed.includes(key));
}
