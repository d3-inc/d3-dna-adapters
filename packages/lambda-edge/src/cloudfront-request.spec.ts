import { describe, expect, it } from 'vitest';
import { cloudFrontRequest } from './cloudfront-event.fixture';
import { requestPresentsPayment } from '@d3-inc/d3-dna-protocol';
import {
  credentialViewOf,
  requestForOrigin,
  requestUnread,
  visitorBodyOf,
  webRequestOf,
} from './cloudfront-request';

const HANDOFF = `${'a'.repeat(22)}.${'b'.repeat(43)}`;

const base64 = (text: string) => Buffer.from(text).toString('base64');

describe('visitorBodyOf', () => {
  it('reads a GET as having no body, whatever it declares', () => {
    const request = cloudFrontRequest({ headers: { 'Content-Length': '12' } });

    expect(visitorBodyOf(request)).toEqual({ state: 'none' });
  });

  it('reads a body CloudFront did not hand over as unseen, not as absent', () => {
    const request = cloudFrontRequest({ method: 'POST', headers: { 'Content-Length': '12' } });

    expect(visitorBodyOf(request)).toEqual({ state: 'unseen' });
  });

  it('reads a chunked body CloudFront did not hand over as unseen', () => {
    const request = cloudFrontRequest({ method: 'POST', headers: { 'Transfer-Encoding': 'chunked' } });

    expect(visitorBodyOf(request)).toEqual({ state: 'unseen' });
  });

  it('reads a POST that declares no body as having none', () => {
    expect(visitorBodyOf(cloudFrontRequest({ method: 'POST' }))).toEqual({ state: 'none' });
  });

  it('reads a body cut at the 40 KB limit as unseen', () => {
    const request = cloudFrontRequest({
      method: 'POST',
      body: { action: 'read-only', encoding: 'base64', data: base64('first part'), inputTruncated: true },
    });

    expect(visitorBodyOf(request)).toEqual({ state: 'unseen' });
  });

  it('decodes a whole base64 body', () => {
    const request = cloudFrontRequest({
      method: 'POST',
      body: { action: 'read-only', encoding: 'base64', data: base64('{"a":1}'), inputTruncated: false },
    });

    const body = visitorBodyOf(request);

    expect(body.state).toBe('whole');
    expect(body.state === 'whole' && new TextDecoder().decode(body.bytes)).toBe('{"a":1}');
  });

  it('reads an included but empty body as none', () => {
    const request = cloudFrontRequest({
      method: 'POST',
      body: { action: 'read-only', encoding: 'base64', data: '', inputTruncated: false },
    });

    expect(visitorBodyOf(request)).toEqual({ state: 'none' });
  });
});

describe('webRequestOf', () => {
  it('builds the URL from the host, path and query the visitor used', () => {
    const request = webRequestOf(cloudFrontRequest({ uri: '/search', querystring: 'q=1&r=2' }));

    expect(request.url).toBe('https://site.example/search?q=1&r=2');
    expect(request.method).toBe('GET');
  });

  it('joins a repeated header with commas and repeated cookies with semicolons', () => {
    const request = webRequestOf(
      cloudFrontRequest({ headers: { Accept: ['text/html', 'application/json'], Cookie: ['a=1', 'b=2'] } })
    );

    expect(request.headers.get('accept')).toBe('text/html, application/json');
    expect(request.headers.get('cookie')).toBe('a=1; b=2');
  });

  it('drops a claimed content-digest when the body was not handed over', () => {
    const request = webRequestOf(
      cloudFrontRequest({
        method: 'POST',
        headers: { 'Content-Length': '12', 'Content-Digest': 'sha-256=:claimed:' },
      })
    );

    expect(request.headers.has('content-digest')).toBe(false);
  });

  it('keeps the claimed content-digest beside a whole body, for the protocol package to overwrite', async () => {
    const request = webRequestOf(
      cloudFrontRequest({
        method: 'POST',
        headers: { 'Content-Digest': 'sha-256=:claimed:' },
        body: { action: 'read-only', encoding: 'base64', data: base64('hello'), inputTruncated: false },
      })
    );

    expect(request.headers.get('content-digest')).toBe('sha-256=:claimed:');
    expect(await request.text()).toBe('hello');
  });

  it('leaves out a header value the platform refuses, and keeps the rest', () => {
    const request = webRequestOf(
      cloudFrontRequest({ headers: { 'X-Broken': 'line\nbreak', 'User-Agent': 'TestBot/1.0' } })
    );

    expect(request.headers.has('x-broken')).toBe(false);
    expect(request.headers.get('user-agent')).toBe('TestBot/1.0');
  });
});

describe('requestForOrigin', () => {
  it('removes a payment header before the origin', () => {
    const request = cloudFrontRequest({
      headers: { 'Payment-Signature': 'credential', Accept: 'text/html' },
    });

    const forOrigin = requestForOrigin(request, webRequestOf(request), 'pass');

    expect(forOrigin.headers['payment-signature']).toBeUndefined();
    expect(forOrigin.headers.accept?.[0]?.value).toBe('text/html');
  });

  it('removes our cookies and keeps the site its own', () => {
    const request = cloudFrontRequest({
      headers: { Cookie: 'session=abc; __Host-d3pay=credential; __Secure-d3visitor=v1; theme=dark' },
    });

    const forOrigin = requestForOrigin(request, webRequestOf(request), 'pass');

    expect(forOrigin.headers.cookie).toEqual([{ key: 'Cookie', value: 'session=abc; theme=dark' }]);
  });

  it('removes the cookie header when every cookie on it was ours', () => {
    const request = cloudFrontRequest({ headers: { Cookie: '__Host-d3pay=credential' } });

    const forOrigin = requestForOrigin(request, webRequestOf(request), 'fail-open');

    expect(forOrigin.headers.cookie).toBeUndefined();
  });

  it('removes a handoff from the query and keeps the other parameters', () => {
    const request = cloudFrontRequest({ uri: '/article', querystring: `page=2&d3pay_handoff=${HANDOFF}` });

    const forOrigin = requestForOrigin(request, webRequestOf(request), 'pass');

    expect(forOrigin.querystring).toBe('page=2');
    expect(forOrigin.uri).toBe('/article');
  });

  it("replaces a visitor's own x-d3-edge with the outcome", () => {
    const request = cloudFrontRequest({ headers: { 'X-D3-Edge': 'block' } });

    const forOrigin = requestForOrigin(request, webRequestOf(request), 'pass');

    expect(forOrigin.headers['x-d3-edge']).toEqual([{ key: 'x-d3-edge', value: 'pass' }]);
  });

  it('leaves a request with nothing of ours as it came, but for the outcome', () => {
    const request = cloudFrontRequest({ querystring: 'a=%20b', headers: { Cookie: 'session=abc' } });
    const before = structuredClone(request);

    const forOrigin = requestForOrigin(request, webRequestOf(request), 'pass');

    expect(forOrigin).toEqual({
      ...before,
      headers: { ...before.headers, 'x-d3-edge': [{ key: 'x-d3-edge', value: 'pass' }] },
    });
  });
});

describe('credentialViewOf', () => {
  it('builds for a method a Web request cannot carry', () => {
    const request = cloudFrontRequest({ method: 'TRACE', headers: { Cookie: 'session=abc' } });

    expect(() => webRequestOf(request)).toThrow();
    expect(credentialViewOf(request).headers.get('cookie')).toBe('session=abc');
  });

  it('shows a payment on the headers or on the URL', () => {
    const byHeader = cloudFrontRequest({ method: 'TRACE', headers: { 'Payment-Signature': 'credential' } });
    const byHandoff = cloudFrontRequest({ method: 'TRACE', querystring: `d3pay_handoff=${HANDOFF}` });

    expect(requestPresentsPayment(credentialViewOf(byHeader))).toBe(true);
    expect(requestPresentsPayment(credentialViewOf(byHandoff))).toBe(true);
    expect(requestPresentsPayment(credentialViewOf(cloudFrontRequest({ method: 'TRACE' })))).toBe(false);
  });
});

describe('requestUnread', () => {
  it("replaces a visitor's own x-d3-edge", () => {
    const request = cloudFrontRequest({ headers: { 'X-D3-Edge': 'pass' } });

    expect(requestUnread(request, 'fail-open').headers['x-d3-edge']).toEqual([
      { key: 'x-d3-edge', value: 'fail-open' },
    ]);
  });
});
