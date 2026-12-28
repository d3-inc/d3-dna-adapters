import {
  handoffFromUrl,
  hasPaymentHeader,
  holdsOwnCookie,
  ORIGIN_STRIPPED_HEADERS,
  PAYMENT_HEADERS,
  readSessionCookie,
  stripOwnCookies,
  stripPayParams,
} from '@d3-inc/d3-dna-protocol';
import type {
  CloudFrontHeaders,
  CloudFrontRequest,
  CloudFrontRequestResult,
  CloudFrontResultResponse,
} from 'aws-lambda';

const EDGE_MODE_HEADER = 'x-d3-edge';

const header = (key: string, value: string) => [{ key, value }];

function staticAnswer(status: string, body: string): CloudFrontResultResponse {
  const headers: CloudFrontHeaders = {
    'content-type': header('content-type', 'application/json; charset=utf-8'),
    'cache-control': header('cache-control', 'no-store'),
    [EDGE_MODE_HEADER]: header(EDGE_MODE_HEADER, 'fail-closed'),
  };
  return { status, headers, body, bodyEncoding: 'text' };
}

/** `clean`'s result, or `whenItThrows`: the caller names the safe answer for a place it cannot read. */
export function cleanedOr<T>(whenItThrows: T, clean: () => T): T {
  try {
    return clean();
  } catch {
    return whenItThrows;
  }
}

function rawCookieOf(request: CloudFrontRequest): string | null {
  const cookie = request.headers.cookie;
  return cookie === undefined ? null : cookie.map((entry) => entry.value).join('; ');
}

/** Presence only, read off the raw event: a payment header, our session cookie or a handoff on the URL. */
function rawPresentsPayment(request: CloudFrontRequest): boolean {
  const sent: Record<string, string> = {};
  for (const name of PAYMENT_HEADERS) {
    // Every value of a repeated header, joined as a Web request joins them: a first empty one must not hide the rest.
    const values = request.headers[name];
    if (values !== undefined) sent[name] = values.map((entry) => entry.value).join(', ');
  }

  const cookie = rawCookieOf(request);
  const session = cookie === null ? null : readSessionCookie(cookie);
  return (
    hasPaymentHeader(sent) ||
    (session !== null && session.length > 0) ||
    handoffFromUrl(`/?${request.querystring}`) !== null
  );
}

/** Our credentials off the raw event, one place at a time. A place that cannot be cleaned is dropped whole. */
function strippedRaw(request: CloudFrontRequest): CloudFrontRequest {
  for (const name of ORIGIN_STRIPPED_HEADERS) delete request.headers[name];

  const cookie = cleanedOr(null, () => rawCookieOf(request));
  if (cookie === null || cleanedOr(true, () => holdsOwnCookie(cookie))) {
    const kept = cookie === null ? null : cleanedOr(null, () => stripOwnCookies(cookie));
    if (kept === null) delete request.headers.cookie;
    else request.headers.cookie = header('Cookie', kept);
  }

  request.querystring = cleanedOr('', () => stripPayParams(`/?${request.querystring}`).slice(2));
  request.headers[EDGE_MODE_HEADER] = header(EDGE_MODE_HEADER, 'fail-open');
  return request;
}

/**
 * For a request the adapter failed on twice: once deciding, once answering that failure. It reads the raw
 * event and nothing else. A request that presents a payment, or that cannot be read well enough to tell, gets
 * the 502. A site that fails closed gets a block. Any other is passed on with our credentials removed.
 */
export function lastResortAnswer(
  request: CloudFrontRequest,
  failMode: 'open' | 'closed'
): CloudFrontRequestResult {
  if (cleanedOr(true, () => rawPresentsPayment(request))) {
    return staticAnswer('502', JSON.stringify({ error: 'payment_unavailable' }));
  }

  if (failMode === 'closed') return staticAnswer('403', JSON.stringify({ blocked: true }));

  return strippedRaw(request);
}
