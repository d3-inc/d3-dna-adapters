import type { CloudFrontHeaders, CloudFrontResultResponse } from 'aws-lambda';

/** CloudFront's cap on a response a viewer-request function generates, headers and body together. */
export const GENERATED_RESPONSE_MAX_BYTES = 40 * 1024;

const REFUSED_HEADERS: ReadonlySet<string> = new Set([
  'content-length',
  'transfer-encoding',
  'via',
  'connection',
  'expect',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'trailer',
  'upgrade',
  'x-cache',
  'x-forwarded-proto',
  'x-real-ip',
  'client-cert',
  'client-cert-chain',
  'cloudfront-viewer-cert-pem',
]);

const REFUSED_HEADER_PREFIXES = ['x-accel-', 'x-amz-cf-', 'x-amzn-', 'x-edge-'] as const;

/**
 * False for a header CloudFront answers with a 502 when a function sets it. An answer's headers are
 * provider and tenant authored, so one such name must cost the header, not the response.
 */
export function cloudFrontAcceptsHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return !REFUSED_HEADERS.has(lower) && !REFUSED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function acceptedHeadersOf(response: Response): CloudFrontHeaders {
  const headers: CloudFrontHeaders = {};
  response.headers.forEach((value, name) => {
    if (name === 'set-cookie' || !cloudFrontAcceptsHeader(name)) return;

    headers[name] = [{ key: name, value }];
  });

  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers['set-cookie'] = cookies.map((value) => ({ key: 'set-cookie', value }));

  return headers;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function headerBytes(headers: CloudFrontHeaders): number {
  let bytes = 0;
  for (const values of Object.values(headers)) {
    for (const { key, value } of values) bytes += byteLength(key ?? '') + byteLength(value);
  }

  return bytes;
}

/** An answer in the shape CloudFront serves, or `null` when it is past the cap and CloudFront would refuse it. */
export async function generatedResponseOf(response: Response): Promise<CloudFrontResultResponse | null> {
  const headers = acceptedHeadersOf(response);
  const body = await response.text();
  if (headerBytes(headers) + byteLength(body) > GENERATED_RESPONSE_MAX_BYTES) return null;

  return {
    status: String(response.status),
    headers,
    ...(body === '' ? {} : { body, bodyEncoding: 'text' as const }),
  };
}
