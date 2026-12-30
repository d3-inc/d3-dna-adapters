import { isNamespaceCookie, isNamespaceParam } from '../namespace';
import { cookieHeaderWithout, RESERVED_COOKIES } from '../pay-session';
import type {
  HeaderStep,
  HtmlInsertStep,
  PaymentInstruction,
  Plan,
  RelayTarget,
  RequestStep,
  ResponseStep,
  StepCondition,
  StepResult,
  UnreadStep,
} from '../types';
import { DNA_CREDENTIAL_HEADERS } from '../x402/payment-header';
import {
  HOP_BY_HOP_HEADERS,
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
  NEVER_FORWARDED_HEADERS,
} from './forwarding.constants';
import { failClosedResponse } from './edge-response';
import { parseHtmlInsert } from './html-insert';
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
import { parseRelayTarget } from './relay-target';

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
  'origin',
  'referer',
  'true-client-ip',
  'x-http-method',
  'x-http-method-override',
  'x-method-override',
  'x-original-url',
  'x-real-ip',
  'x-rewrite-url',
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
  // What only DNA's verdict may tell the origin.
  'x-d3-identity',
  'x-d3-tier',
]);
const PROTECTED_REQUEST_PREFIXES = ['cf-', 'sec-', 'x-forwarded-', 'x-middleware-', 'x-vercel-'];

export function isProtectedHeader(phase: 'request' | 'response', name: string): boolean {
  if (name.startsWith('access-control-')) return phase === 'response';

  if (phase === 'response') return PROTECTED_RESPONSE_HEADERS.has(name);

  // A CGI origin reads `x_real_ip` and `x-real-ip` as one variable.
  const hyphenated = name.replaceAll('_', '-');
  return (
    PROTECTED_REQUEST_HEADERS.has(hyphenated) ||
    PROTECTED_REQUEST_PREFIXES.some((prefix) => hyphenated.startsWith(prefix))
  );
}

/**
 * The plan a decision carried, `undefined` when it carried none, or null when its shape is not one a plan has. A step
 * this build cannot read is kept as `unread`, so an endpoint may add steps and fields that an older build skips.
 */
export function parsePlan(raw: unknown): Plan | null | undefined {
  return parsePlanWith(raw, parseHtmlInsert);
}

/** Reads an `html.insert`, or null for one it cannot run. */
export type HtmlInsertReader = (raw: Raw) => HtmlInsertStep | null;

/** `parsePlan` with its own `html.insert` reader, so a build that edits no page need not bundle those checks. */
export function parsePlanWith(raw: unknown, readInsert: HtmlInsertReader): Plan | null | undefined {
  if (raw === undefined) return undefined;

  if (!isRecord(raw) || !fitsJsonBytes(raw, PLAN_LIMITS.bytes)) return null;

  if (raw.report !== undefined && typeof raw.report !== 'boolean') return null;

  if (raw.standing !== undefined && typeof raw.standing !== 'boolean') return null;

  const request = parseSteps(raw.request, parseRequestStep);
  const response = parseSteps(raw.response, (step) => parseResponseStepWith(step, readInsert));
  if (request === null || response === null) return null;

  // A request relay replaces the origin, so a step after it could never run.
  const relayAt = request.findIndex((step) => step.do === 'relay');
  if (relayAt !== -1 && relayAt !== request.length - 1) return null;

  return { request, response, report: raw.report === true, standing: raw.standing !== false };
}

function parseSteps<T>(raw: unknown, parseOne: (step: Raw) => T | null): Array<T | UnreadStep> | null {
  if (raw === undefined) return [];

  return parseBoundedList(raw, { min: 0, max: PLAN_LIMITS.stepsPerPhase }, (entry) =>
    isRecord(entry) ? (parseOne(entry) ?? unreadStep(entry)) : null
  );
}

/** Anything but an absent or false `must` is read as required: a step this build cannot read may mean what it says. */
function unreadStep(raw: Raw): UnreadStep {
  return raw.must === undefined || raw.must === false ? { do: 'unread' } : { do: 'unread', must: true };
}

export function hasUnreadRequiredStep(steps: ReadonlyArray<RequestStep | ResponseStep>): boolean {
  return steps.some((step) => step.do === 'unread' && step.must === true);
}

/** Whether the answer must be a 502 when this step cannot run or apply. A relay says so by its `onFail`. */
export function isRequiredStep(step: RequestStep | ResponseStep): boolean {
  return step.do === 'relay' ? step.onFail === 'error' : step.must === true;
}

function parseRequestStep(raw: Raw): RequestStep | null {
  if (raw.must !== undefined && typeof raw.must !== 'boolean') return null;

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
      if (!hasOnly(raw, ['do', 'to', 'budgetMs', 'onFail', 'carry'])) return null;

      const target = parseRelayTarget(raw);
      return target === null ? null : { do: 'relay', ...target };
    }

    default:
      return parseHeaderStep(raw, 'request', ['do', 'name', 'value', 'must']);
  }
}

/** One response step, kept as `unread` when this build cannot read it; null for what is no step at all. */
export function readResponseStep(raw: unknown): ResponseStep | null {
  if (!isRecord(raw)) return null;

  return parseResponseStepWith(raw, parseHtmlInsert) ?? unreadStep(raw);
}

function parseResponseStepWith(raw: Raw, readInsert: HtmlInsertReader): ResponseStep | null {
  if (raw.must !== undefined && typeof raw.must !== 'boolean') return null;

  const when = raw.when === undefined ? undefined : parseCondition(raw.when);
  if (when === null) return null;

  const conditioned = when === undefined ? {} : { when };
  if (raw.do === 'relay') {
    if (!hasOnly(raw, ['do', 'to', 'budgetMs', 'onFail', 'carry', 'when'])) return null;

    const target = parseRelayTarget(raw);
    return target === null ? null : { do: 'relay', ...target, ...conditioned };
  }

  if (raw.do === 'html.insert') {
    const insert = readInsert(raw);
    return insert === null ? null : { ...insert, ...mustOf(raw), ...conditioned };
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

/** The origin request with every request step this build could read applied, in order. */
export function applyRequestSteps(request: Request, steps: readonly RequestStep[]): Request {
  if (steps.length === 0) return request;

  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const step of steps) {
    if (step.do === 'query.remove') removeQueryParam(url, step.name);
    else if (step.do === 'cookie.remove') removeCookie(headers, step.name);
    else if (isHeaderStep(step)) applyHeaderStep(headers, step);
  }

  return new Request(url, new Request(request, { headers }));
}

/** Each request step's outcome. A relay's is what became of it; every other step this build reads always applies. */
export function requestResults(
  steps: readonly RequestStep[],
  relayed: StepResult['outcome'] = 'applied'
): StepResult[] {
  return steps.map((step, index): StepResult => {
    const outcome = step.do === 'unread' ? 'unsupported' : step.do === 'relay' ? relayed : 'applied';
    return { phase: 'request', index, outcome };
  });
}

/** The relay a request phase ends with. */
export function plannedRequestRelay(steps: readonly RequestStep[]): RelayTarget | null {
  const last = steps.at(-1);
  if (last?.do !== 'relay') return null;

  const { do: _do, ...target } = last;
  return target;
}

/** The answer when a required step could not run or apply. */
export function stepUnavailableResponse(payment: PaymentInstruction | undefined): Response {
  return withPaymentHeaders(failClosedResponse('step_unavailable'), payment);
}

/** Each step's outcome in a phase that never ran. */
export function unrunResults(
  phase: StepResult['phase'],
  steps: ReadonlyArray<RequestStep | ResponseStep>
): StepResult[] {
  return steps.map((step, index): StepResult => ({
    phase,
    index,
    outcome: step.do === 'unread' ? 'unsupported' : 'skipped',
  }));
}

/** One outcome for every response step, on a platform that never sees the origin's response. */
export function uniformResponseResults(count: number, outcome: StepResult['outcome']): StepResult[] {
  return Array.from({ length: count }, (_, index): StepResult => ({ phase: 'response', index, outcome }));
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
