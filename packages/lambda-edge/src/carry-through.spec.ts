import type { CloudFrontHeaders, CloudFrontRequest, CloudFrontResponse } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { CARRY_HEADER, CARRY_MAX_LENGTH, createCarrySeal } from './carry';
import {
  cloudFrontHeaders,
  viewerRequestEvent,
  viewerResponseEvent,
  type RequestShape,
} from './cloudfront-event.fixture';
import type { LambdaEdgeConfig } from './config';
import { createViewerRequestHandler } from './viewer-request';
import { createViewerResponseHandler } from './viewer-response';

const CONFIG: LambdaEdgeConfig = {
  apiKey: 'test-key',
  endpoint: 'https://edge-api.example/v1/decision',
  viewerResponse: true,
};
const SESSION = '__Host-d3pay=session; Path=/; Secure; HttpOnly';
const VISITOR = '__Host-d3visitor=v1; Path=/; Secure';
const PAID_PASS = {
  action: 'pass',
  payment: {
    headers: {
      'payment-response': 'receipt',
      'access-control-expose-headers': 'payment-response',
      'set-cookie': SESSION,
    },
    setCookies: [VISITOR],
  },
};

const answering = (decision: unknown) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(decision), { status: 200 }));

async function requestAfterFirst(
  decision: unknown,
  shape: RequestShape = {},
  config: LambdaEdgeConfig = CONFIG
): Promise<CloudFrontRequest> {
  const handler = createViewerRequestHandler(config, { fetchImpl: answering(decision) });
  return (await handler(viewerRequestEvent(shape))) as CloudFrontRequest;
}

async function responseAfterSecond(
  request: CloudFrontRequest,
  originHeaders: Record<string, string | string[]> = {},
  config: Pick<LambdaEdgeConfig, 'apiKey'> = CONFIG
): Promise<CloudFrontResponse> {
  const { config: cloudFront, response } = viewerResponseEvent({}).Records[0]!.cf;
  const event = {
    Records: [
      {
        cf: {
          config: cloudFront,
          request,
          response: { ...response, headers: cloudFrontHeaders(originHeaders) },
        },
      },
    ],
  };
  return (await createViewerResponseHandler(config)(event)) as CloudFrontResponse;
}

const valuesOf = (headers: CloudFrontHeaders, name: string) => headers[name]?.map(({ value }) => value);

describe('a paid pass, through both functions', () => {
  it('gives the visitor the receipt and our cookies, and keeps the cookies of the site', async () => {
    const request = await requestAfterFirst(PAID_PASS);

    const { headers } = await responseAfterSecond(request, {
      'Set-Cookie': ['site=1', 'theme=dark'],
      'Access-Control-Expose-Headers': 'x-site',
      'Cache-Control': 'public, max-age=300',
      'Content-Type': 'text/html',
    });

    expect(valuesOf(headers, 'set-cookie')).toEqual(['site=1', 'theme=dark', SESSION, VISITOR]);
    expect(valuesOf(headers, 'payment-response')).toEqual(['receipt']);
    expect(valuesOf(headers, 'access-control-expose-headers')).toEqual(['x-site, payment-response']);
    expect(valuesOf(headers, 'cache-control')).toEqual(['private, max-age=300']);
    expect(headers['content-type']).toEqual([{ key: 'Content-Type', value: 'text/html' }]);
  });

  it('leaves nothing readable on the request the origin may get', async () => {
    const request = await requestAfterFirst(PAID_PASS);

    expect(request.headers[CARRY_HEADER]).toHaveLength(1);
    expect(JSON.stringify(request)).not.toMatch(/session|receipt/);
  });

  it('serves the page without them when the second function holds another key', async () => {
    const request = await requestAfterFirst(PAID_PASS);

    const response = await responseAfterSecond(
      request,
      { 'Set-Cookie': 'site=1' },
      { apiKey: 'another-key' }
    );

    expect(valuesOf(response.headers, 'set-cookie')).toEqual(['site=1']);
    expect(valuesOf(response.headers, 'x-d3-edge')).toEqual(['pass']);
  });

  it('never sets a header CloudFront refuses, which would be a 502', async () => {
    const request = await requestAfterFirst({
      action: 'pass',
      payment: { headers: { 'x-amz-cf-id': 'forged', via: 'us', 'payment-response': 'receipt' } },
    });

    const { headers } = await responseAfterSecond(request);

    expect(headers['x-amz-cf-id']).toBeUndefined();
    expect(headers.via).toBeUndefined();
    expect(valuesOf(headers, 'payment-response')).toEqual(['receipt']);
  });

  it('serves the page without them when they are too long to carry', async () => {
    const request = await requestAfterFirst({
      action: 'pass',
      payment: { headers: { 'payment-response': 'x'.repeat(CARRY_MAX_LENGTH) } },
    });

    expect(request.headers[CARRY_HEADER]).toBeUndefined();
    expect(valuesOf(request.headers, 'x-d3-edge')).toEqual(['pass']);
  });
});

describe('a value the visitor sent under our name', () => {
  const forged = createCarrySeal('test-key').seal({ headers: { 'set-cookie': 'forged=1' } });
  const shape: RequestShape = { headers: { 'X-Dna-Carry': forged } };

  it.each([
    ['a pass', { action: 'pass' }, CONFIG],
    ['a failed call', { action: 'neither' }, CONFIG],
    ['DNA switched off', { action: 'pass' }, { ...CONFIG, enabled: false }],
  ])('is removed on %s', async (_when, decision, config) => {
    expect((await requestAfterFirst(decision, shape, config)).headers[CARRY_HEADER]).toBeUndefined();
  });

  it('is removed when the adapter cannot read the request', async () => {
    const request = await requestAfterFirst({ action: 'pass' }, { ...shape, method: 'TRACE' });

    expect(request.headers[CARRY_HEADER]).toBeUndefined();
  });
});

describe('what the call declares', () => {
  async function payloadWith(config: LambdaEdgeConfig): Promise<Record<string, unknown>> {
    const fetchImpl = answering({ action: 'pass' });
    const headers = {
      Cookie: 'theme=dark; secret=1',
      Authorization: 'Bearer site',
      'X-Plan': 'gold',
      'X-Hidden': 'h',
    };
    await createViewerRequestHandler(config, { fetchImpl })(viewerRequestEvent({ headers }));
    return JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)) as Record<string, unknown>;
  }

  it('is revision 2 with the second function in place, and every header but the credentials goes', async () => {
    const payload = await payloadWith({ ...CONFIG, sendCookies: ['theme'] });

    expect(payload.adapterSet).toBe(2);
    expect(payload.headers).toMatchObject({ 'x-plan': 'gold' });
    expect(payload.cookies).toMatchObject({ theme: 'dark' });
    expect(JSON.stringify(payload)).not.toContain('Bearer site');
  });

  it('names what the site keeps back, and never sends its value', async () => {
    const payload = await payloadWith({
      ...CONFIG,
      excludeHeaders: ['X-Hidden'],
      excludeCookies: ['secret'],
    });

    expect(payload.excluded).toEqual({ headers: ['x-hidden'], cookies: ['secret'] });
    expect(payload.headers).not.toHaveProperty('x-hidden');
    expect(payload.cookies).not.toHaveProperty('secret');
  });

  it('is no revision without it, so DNA never starts what this install cannot finish', async () => {
    const payload = await payloadWith({ ...CONFIG, viewerResponse: false });

    expect(payload.adapterSet).toBeUndefined();
    expect(payload.cookies).toBeUndefined();
  });

  it('carries nothing without it', async () => {
    const request = await requestAfterFirst(PAID_PASS, {}, { ...CONFIG, viewerResponse: false });

    expect(request.headers[CARRY_HEADER]).toBeUndefined();
  });
});
