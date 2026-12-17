import type { LocalOutcome } from './local-rules';

/** The decision call's statement of the rate the request was drawn at; the worker counts the request `1 / rate` times. */
export const SAMPLE_RATE_HEADER = 'x-d3-sample-rate';

/**
 * Whether to send this request for a decision, at `rate`: the rate to report for a sent request, `1` for one
 * that is always sent, or `null` to skip it. A paying request is never skipped (that would serve a paid page
 * free), nor a signed one or a request for DNA's own endpoints.
 */
export function drawSampleRate(request: Request, rate: number, paying: boolean): number | null {
  if (rate >= 1 || paying || isSigned(request) || isDnaEndpoint(new URL(request.url).pathname)) return 1;

  return Math.random() < rate ? rate : null;
}

export function sampleRateFor(outcome: LocalOutcome, siteRate: number): number {
  return outcome.kind === 'sample' ? outcome.rate : siteRate;
}

function isSigned(request: Request): boolean {
  return request.headers.has('signature') || request.headers.has('signature-input');
}

function isDnaEndpoint(path: string): boolean {
  return path.startsWith('/.well-known/d3/') || path === '/.well-known/poppy.json';
}
