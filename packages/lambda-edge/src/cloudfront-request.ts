import { applyRequestSteps, stripPaymentHeaders, type RequestStep } from '@d3-inc/d3-dna-protocol';
import type { CloudFrontRequest } from 'aws-lambda';
import { cloudFrontAcceptsHeader } from './cloudfront-response';

const BODYLESS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

const EDGE_MODE_HEADER = 'x-d3-edge';

/** What this run can know of the visitor's body. `unseen`: there is one, and CloudFront did not hand all of it over. */
export type VisitorBody =
  { state: 'none' } | { state: 'whole'; bytes: Uint8Array<ArrayBuffer> } | { state: 'unseen' };

function firstValue(request: CloudFrontRequest, name: string): string | undefined {
  return request.headers[name]?.[0]?.value;
}

function declaresBody(request: CloudFrontRequest): boolean {
  const length = Number(firstValue(request, 'content-length') ?? '0');
  return length > 0 || firstValue(request, 'transfer-encoding') !== undefined;
}

/**
 * CloudFront hands a function the body only when the trigger includes it, and then only the first 40 KB.
 * A body that is cut short or not handed over cannot be hashed, so it must not read as "no body".
 */
export function visitorBodyOf(request: CloudFrontRequest): VisitorBody {
  if (BODYLESS_METHODS.has(request.method)) return { state: 'none' };

  const body = request.body;
  if (body === undefined) return declaresBody(request) ? { state: 'unseen' } : { state: 'none' };

  if (body.inputTruncated) return { state: 'unseen' };

  if (body.data === '') return { state: 'none' };

  const bytes =
    body.encoding === 'base64'
      ? new Uint8Array(Buffer.from(body.data, 'base64'))
      : new Uint8Array(new TextEncoder().encode(body.data));
  return { state: 'whole', bytes };
}

/** A header the platform's `Headers` refuses is left out: one bad value must not stop the decision call. */
export function appendIfRepresentable(headers: Headers, name: string, value: string): void {
  try {
    headers.append(name, value);
  } catch {
    // Left out: an unrepresentable value cannot be part of a signature DNA would verify.
  }
}

function webHeadersOf(request: CloudFrontRequest): Headers {
  const headers = new Headers();
  for (const [name, values] of Object.entries(request.headers)) {
    const joined = values.map((entry) => entry.value).join(name === 'cookie' ? '; ' : ', ');
    appendIfRepresentable(headers, name, joined);
  }

  return headers;
}

function queryOf(request: CloudFrontRequest): string {
  return request.querystring === '' ? '' : `?${request.querystring}`;
}

/**
 * A stand-in for a request `webRequestOf` could not build, holding only where our credentials ride: the headers
 * and the query. For spotting a payment and stripping, never for a decision call.
 */
export function credentialViewOf(request: CloudFrontRequest): Request {
  return new Request(`https://unread.invalid/${queryOf(request)}`, { headers: webHeadersOf(request) });
}

/**
 * The visitor's request as a Web `Request`, the shape the protocol package reads. The viewer-request event
 * does not say whether the visitor used TLS, so the URL says `https`.
 */
export function webRequestOf(request: CloudFrontRequest): Request {
  const headers = webHeadersOf(request);
  const body = visitorBodyOf(request);
  // An unhashed body must not ride a digest the client only claimed (PROTOCOL.md, content-digest).
  if (body.state === 'unseen') headers.delete('content-digest');

  return new Request(`https://${headers.get('host') ?? ''}${request.uri}${queryOf(request)}`, {
    method: request.method,
    headers,
    ...(body.state === 'whole' ? { body: body.bytes } : {}),
  });
}

/**
 * The event's request, as the origin gets it: our credentials off its headers, cookies and URL, DNA's request steps
 * run on it, and the outcome under `x-d3-edge`, replacing whatever the visitor sent under that name. A header no
 * step touched stays exactly as CloudFront gave it.
 */
export function requestForOrigin(
  request: CloudFrontRequest,
  sent: Request,
  mode: string,
  steps: readonly RequestStep[] = []
): CloudFrontRequest {
  const clean = applyRequestSteps(stripPaymentHeaders(sent), steps);

  for (const name of Object.keys(request.headers)) {
    if (sent.headers.has(name) && !clean.headers.has(name)) delete request.headers[name];
  }

  clean.headers.forEach((value, name) => {
    if (value === sent.headers.get(name) || !cloudFrontAcceptsHeader(name)) return;

    request.headers[name] = [{ key: name === 'cookie' ? 'Cookie' : name, value }];
  });

  if (clean.url !== sent.url) request.querystring = new URL(clean.url).search.slice(1);

  request.headers[EDGE_MODE_HEADER] = [{ key: EDGE_MODE_HEADER, value: mode }];
  return request;
}
