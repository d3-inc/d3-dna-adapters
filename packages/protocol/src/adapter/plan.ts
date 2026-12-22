import { isNamespaceCookie, isNamespaceParam } from '../namespace';
import { cookieHeaderWithout, RESERVED_COOKIES } from '../pay-session';
import type {
  BodyStep,
  HeaderStep,
  PaymentInstruction,
  Plan,
  RelayTarget,
  RequestStep,
  ResponseStep,
  StepCondition,
  StepResult,
} from '../types';
import { DNA_CREDENTIAL_HEADERS } from '../x402/payment-header';
import {
  HOP_BY_HOP_HEADERS,
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
  NEVER_FORWARDED_HEADERS,
} from './forwarding.constants';
import { isBodyStepName, parseBodyStep } from './body-steps';
import { failClosedResponse } from './edge-response';
import { linkHeaderNamesForbiddenRel } from './link-rel';
import { mediaTypeOf } from './media-type';
import {
  COOKIE_NAME,
  fitsJsonBytes,
  hasOnly,
  HEADER_NAME,
  isRecord,
  mustOf,
  parseBoundedList,
  QUERY_NAME,
  type Raw,
} from './parse.utils';
import { withPaymentHeaders } from './payment-response';
import { parseRelayTarget, parseResponseRelayTarget } from './relay-target';

export const PLAN_LIMITS = {
  bytes: 16_384,
  stepsPerPhase: 32,
  valueLength: 4096,
  statuses: 16,
  types: 8,
} as const;

const HEADER_VALUE = /^[\x20-\x7e\t]*$/;
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

// An instruction must never weaken what the site's own security headers promise, nor touch the body's framing.
const PROTECTED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  ...HOP_BY_HOP_HEADERS,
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
  ...HOP_BY_HOP_HEADERS,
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

/**
 * The plan a decision carried, `undefined` when it carried none, or null when any part of it is not exactly what
 * this build understands. A plan is all or nothing: a dropped step could be the one marked `must`.
 */
export function parsePlan(raw: unknown): Plan | null | undefined {
  return parsePlanWith(raw, parseBodyStep);
}

/** Reads a body step's fields, or refuses it. */
export type BodyStepReader = (raw: Raw) => BodyStep | null;

/** `parsePlan` with its own body step reader, so a build that runs no body step need not bundle their checks. */
export function parsePlanWith(raw: unknown, parseBody: BodyStepReader): Plan | null | undefined {
  if (raw === undefined) return undefined;

  if (
    !isRecord(raw) ||
    !hasOnly(raw, ['request', 'response', 'report', 'standing']) ||
    !fitsJsonBytes(raw, PLAN_LIMITS.bytes)
  ) {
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

function parseSteps<T>(raw: unknown, parseOne: (entry: unknown) => T | null): T[] | null {
  if (raw === undefined) return [];

  return parseBoundedList(raw, { min: 0, max: PLAN_LIMITS.stepsPerPhase }, parseOne);
}

function parseRequestStep(raw: unknown): RequestStep | null {
  if (!isRecord(raw) || (raw.must !== undefined && typeof raw.must !== 'boolean')) return null;

  switch (raw.do) {
    case 'cookie.remove':
      return hasOnly(raw, ['do', 'name', 'must']) && isCookieName(raw.name)
        ? { do: 'cookie.remove', name: raw.name, ...mustOf(raw) }
        : null;
    case 'query.remove':
      return hasOnly(raw, ['do', 'name', 'must']) && isQueryName(raw.name)
        ? { do: 'query.remove', name: raw.name, ...mustOf(raw) }
        : null;
    case 'relay': {
      if (!hasOnly(raw, ['do', 'to', 'budgetMs', 'onFail', 'carry', 'must'])) return null;

      const target = parseRelayTarget(raw);
      return target === null ? null : { do: 'relay', ...target, ...mustOf(raw) };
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

    const target = parseResponseRelayTarget(raw);
    return target === null ? null : { do: 'relay', ...target, ...mustOf(raw), ...conditioned };
  }

  if (isBodyStepName(raw.do)) {
    const body = parseBody(raw);
    return body === null ? null : { ...body, ...mustOf(raw), ...conditioned };
  }

  const step = parseHeaderStep(raw, 'response', ['do', 'name', 'value', 'must', 'when']);
  return step === null ? null : { ...step, ...conditioned };
}

function parseHeaderStep(
  raw: Raw,
  phase: 'request' | 'response',
  allowed: readonly string[]
): HeaderStep | null {
  if (!hasOnly(raw, allowed) || typeof raw.name !== 'string' || !HEADER_NAME.test(raw.name)) return null;

  if (isProtectedHeader(phase, raw.name)) return null;

  if (raw.do === 'header.remove') {
    return raw.value === undefined ? { do: 'header.remove', name: raw.name, ...mustOf(raw) } : null;
  }

  if (raw.do !== 'header.set' && raw.do !== 'header.append') return null;

  if (!isHeaderValue(raw.value) || isForbiddenLink(raw.name, raw.value)) return null;

  return { do: raw.do, name: raw.name, value: raw.value, ...mustOf(raw) };
}

function parseCondition(raw: unknown): StepCondition | null {
  if (!isRecord(raw) || !hasOnly(raw, ['status', 'type'])) return null;

  const condition: StepCondition = {};
  if (raw.status !== undefined) {
    const statuses = parseBoundedList(raw.status, { min: 1, max: PLAN_LIMITS.statuses }, statusOf);
    if (statuses === null) return null;

    condition.status = statuses;
  }

  if (raw.type !== undefined) {
    const types = parseBoundedList(raw.type, { min: 1, max: PLAN_LIMITS.types }, conditionTypeOf);
    if (types === null) return null;

    condition.type = types;
  }

  return condition;
}

function statusOf(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : null;
}

function conditionTypeOf(raw: unknown): string | null {
  return typeof raw === 'string' && MEDIA_TYPE.test(raw) ? raw : null;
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
export function stepUnavailableResponse(payment: PaymentInstruction | undefined): Response {
  return withPaymentHeaders(failClosedResponse('step_unavailable'), payment);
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

  return when.type.includes(mediaTypeOf(response.headers.get('content-type')));
}

export function isHeaderStep(step: RequestStep | ResponseStep): step is HeaderStep {
  return step.do === 'header.set' || step.do === 'header.append' || step.do === 'header.remove';
}

export function applyHeaderStep(headers: Headers, step: HeaderStep): void {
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

  const kept = cookieHeaderWithout(cookie, (each) => each === name);
  if (kept === null) headers.delete('cookie');
  else headers.set('cookie', kept);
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

function isForbiddenLink(name: string, value: string): boolean {
  return name === 'link' && linkHeaderNamesForbiddenRel(value);
}

function isHeaderValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= PLAN_LIMITS.valueLength && HEADER_VALUE.test(value);
}
