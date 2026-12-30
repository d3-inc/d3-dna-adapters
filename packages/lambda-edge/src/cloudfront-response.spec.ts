import { describe, expect, it } from 'vitest';
import {
  cloudFrontAcceptsHeader,
  generatedResponseOf,
  GENERATED_RESPONSE_MAX_BYTES,
} from './cloudfront-response';

describe('cloudFrontAcceptsHeader', () => {
  it.each(['content-type', 'cache-control', 'set-cookie', 'www-authenticate', 'x-d3-edge', 'location'])(
    'accepts %s',
    (name) => {
      expect(cloudFrontAcceptsHeader(name)).toBe(true);
    }
  );

  it.each([
    'Content-Length',
    'transfer-encoding',
    'Via',
    'connection',
    'keep-alive',
    'upgrade',
    'x-cache',
    'X-Amz-Cf-Id',
    'x-amzn-trace-id',
    'x-edge-location',
    'X-Accel-Redirect',
    'x-real-ip',
    'Client-Cert',
    'client-cert-chain',
    'cloudfront-viewer-cert-pem',
  ])('refuses %s', (name) => {
    expect(cloudFrontAcceptsHeader(name)).toBe(false);
  });
});

describe('generatedResponseOf', () => {
  it('carries the status, headers and body', async () => {
    const generated = await generatedResponseOf(
      new Response('{"blocked":true}', {
        status: 403,
        headers: { 'content-type': 'application/json', 'x-d3-edge': 'block' },
      })
    );

    expect(generated).toEqual({
      status: '403',
      headers: {
        'content-type': [{ key: 'content-type', value: 'application/json' }],
        'x-d3-edge': [{ key: 'x-d3-edge', value: 'block' }],
      },
      body: '{"blocked":true}',
      bodyEncoding: 'text',
    });
  });

  it('drops a header CloudFront would answer with a 502, and keeps the answer', async () => {
    const generated = await generatedResponseOf(
      new Response('paid', { status: 402, headers: { 'x-amz-cf-id': 'forged', 'payment-required': 'offer' } })
    );

    expect(generated?.headers?.['x-amz-cf-id']).toBeUndefined();
    expect(generated?.headers?.['payment-required']?.[0]?.value).toBe('offer');
    expect(generated?.status).toBe('402');
  });

  it('keeps each Set-Cookie as a header of its own', async () => {
    const headers = new Headers();
    headers.append('set-cookie', '__Host-d3pay=a; Path=/; Secure');
    headers.append('set-cookie', '__Secure-d3visitor=b; Path=/; Secure');

    const generated = await generatedResponseOf(new Response(null, { status: 302, headers }));

    expect(generated?.headers?.['set-cookie']).toEqual([
      { key: 'set-cookie', value: '__Host-d3pay=a; Path=/; Secure' },
      { key: 'set-cookie', value: '__Secure-d3visitor=b; Path=/; Secure' },
    ]);
  });

  it('sends a redirect with no body field', async () => {
    const generated = await generatedResponseOf(
      new Response(null, { status: 302, headers: { location: 'https://pay.example/approve' } })
    );

    expect(generated).toEqual({
      status: '302',
      headers: { location: [{ key: 'location', value: 'https://pay.example/approve' }] },
    });
  });

  it('refuses a body past the cap', async () => {
    const generated = await generatedResponseOf(new Response('x'.repeat(GENERATED_RESPONSE_MAX_BYTES + 1)));

    expect(generated).toBeNull();
  });

  it('counts the headers toward the cap', async () => {
    const body = 'x'.repeat(GENERATED_RESPONSE_MAX_BYTES - 100);
    const fits = await generatedResponseOf(new Response(body, { headers: { 'content-type': 'a/b' } }));
    const over = await generatedResponseOf(
      new Response(body, { headers: { 'content-type': 'a/b', 'x-long': 'y'.repeat(200) } })
    );

    expect(fits).not.toBeNull();
    expect(over).toBeNull();
  });

  it('counts bytes, not characters', async () => {
    const generated = await generatedResponseOf(
      new Response('é'.repeat(GENERATED_RESPONSE_MAX_BYTES / 2 + 1))
    );

    expect(generated).toBeNull();
  });
});
