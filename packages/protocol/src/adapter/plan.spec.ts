import { describe, expect, it } from 'vitest';
import vectors from '../vectors/plan-parse.json';
import {
  applyRequestSteps,
  applyResponseSteps,
  isProtectedHeader,
  parsePlan,
  removeQueryParam,
} from './plan';

describe('parsePlan: the shared vectors', () => {
  for (const vector of vectors.cases) {
    it(`${vector.valid ? 'accepts' : 'refuses'} ${vector.name}`, () => {
      expect(parsePlan(vector.plan) !== null).toBe(vector.valid);
    });
  }
});

describe('parsePlan', () => {
  it('reads no plan as undefined, apart from a plan it refuses', () => {
    expect(parsePlan(undefined)).toBeUndefined();
    expect(parsePlan(null)).toBeNull();
  });
});

describe('isProtectedHeader', () => {
  it('keeps CORS on the response only', () => {
    expect(isProtectedHeader('response', 'access-control-allow-origin')).toBe(true);
    expect(isProtectedHeader('request', 'access-control-request-method')).toBe(false);
  });

  it.each([
    'mcp-param-dna-key',
    'cf-access-jwt-assertion',
    'cf-access-client-secret',
    'x-vercel-oidc-token',
    'cf-access-authenticated-user-email',
    'x-forwarded-for',
    'x-forwarded-host',
    'forwarded',
    'x-real-ip',
    'true-client-ip',
    'x-original-url',
    'x-http-method-override',
    'x-middleware-rewrite',
    'content-type',
  ])(
    'keeps %s on the request, which the origin trusts as a credential or a fact about the visitor',
    (name) => {
      expect(isProtectedHeader('request', name)).toBe(true);
    }
  );

  it.each(['location', 'refresh', 'clear-site-data', 'content-type', 'reporting-endpoints'])(
    'keeps %s on the response, which moves or wipes the visitor',
    (name) => {
      expect(isProtectedHeader('response', name)).toBe(true);
    }
  );

  it("leaves a header of DNA's own open on both", () => {
    expect(isProtectedHeader('request', 'x-dna-agent')).toBe(false);
    expect(isProtectedHeader('response', 'link')).toBe(false);
  });
});

describe('applyRequestSteps', () => {
  it('edits headers, one cookie and one parameter, in order, and keeps the method and body', async () => {
    const request = new Request('https://ai.d3.com/a?keep=1&utm_source=x', {
      method: 'POST',
      headers: { cookie: 'tracking=1; session=abc', 'x-debug': '1' },
      body: 'payload',
    });
    const { request: edited, results } = applyRequestSteps(request, [
      { do: 'header.set', name: 'x-agent', value: 'GPTBot' },
      { do: 'header.remove', name: 'x-debug' },
      { do: 'cookie.remove', name: 'tracking' },
      { do: 'query.remove', name: 'utm_source' },
    ]);

    expect(edited.url).toBe('https://ai.d3.com/a?keep=1');
    expect(edited.method).toBe('POST');
    expect(await edited.text()).toBe('payload');
    expect(edited.headers.get('x-agent')).toBe('GPTBot');
    expect(edited.headers.has('x-debug')).toBe(false);
    expect(edited.headers.get('cookie')).toBe('session=abc');
    expect(results.every((result) => result.outcome === 'applied')).toBe(true);
  });

  it('removes a parameter and leaves every other byte of the query as sent', () => {
    const url = new URL('https://ai.d3.com/a?a=b%20c&utm_source=x&q=~&flag&s=1;t=2');
    removeQueryParam(url, 'utm_source');

    expect(url.search).toBe('?a=b%20c&q=~&flag&s=1;t=2');
  });

  it('leaves the URL as sent when the parameter is absent', () => {
    const request = new Request('https://ai.d3.com/a?a=b%20c&flag');

    expect(applyRequestSteps(request, [{ do: 'query.remove', name: 'utm_source' }]).request.url).toBe(
      request.url
    );
  });

  it('removes a parameter sent encoded, by its decoded name', () => {
    const url = new URL('https://ai.d3.com/a?utm%5Fsource=x&keep=1');
    removeQueryParam(url, 'utm_source');

    expect(url.search).toBe('?keep=1');
  });

  it('drops the cookie header when its last cookie is removed', () => {
    const request = new Request('https://ai.d3.com/a', { headers: { cookie: 'tracking=1' } });

    expect(
      applyRequestSteps(request, [{ do: 'cookie.remove', name: 'tracking' }]).request.headers.has('cookie')
    ).toBe(false);
  });
});

describe('applyResponseSteps', () => {
  const page = () =>
    new Response('<p>hi</p>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });

  it('runs a step whose when holds, and skips one whose when fails', async () => {
    const { response, results } = applyResponseSteps(page(), [
      { do: 'header.set', name: 'x-robots-tag', value: 'noai', when: { status: [200], type: ['text/html'] } },
      { do: 'header.set', name: 'x-json-only', value: '1', when: { type: ['application/json'] } },
    ]);

    expect(response.headers.get('x-robots-tag')).toBe('noai');
    expect(response.headers.has('x-json-only')).toBe(false);
    expect(results.map((result) => result.outcome)).toEqual(['applied', 'skipped']);
    expect(await response.text()).toBe('<p>hi</p>');
  });

  it('passes a protocol switch untouched, since a rebuilt response would lose its socket', () => {
    const upgrade = new Response(null, { status: 200 });
    Object.defineProperty(upgrade, 'status', { value: 101 });
    const { response, results } = applyResponseSteps(upgrade, [
      { do: 'header.set', name: 'x-a', value: '1' },
    ]);

    expect(response).toBe(upgrade);
    expect(results.map((result) => result.outcome)).toEqual(['skipped']);
  });

  it('appends beside an existing value rather than replacing it', () => {
    const origin = new Response(null, { headers: { link: '</a>; rel="next"' } });
    const { response } = applyResponseSteps(origin, [
      { do: 'header.append', name: 'link', value: '</.well-known/poppy.json>; rel="alternate"' },
    ]);

    expect(response.headers.get('link')).toBe('</a>; rel="next", </.well-known/poppy.json>; rel="alternate"');
  });
});
