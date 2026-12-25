import { describe, expect, it, vi } from 'vitest';
import { NO_EXCLUSIONS } from './forward-all';
import { ProfileStore } from './profile-store';
import { relayEndpoint } from './relay';
import { isPrivateAnswer, relayedHeaders, responseRelayFor } from './response-relay';

const HOST = 'shop.example';
const BODY = new TextEncoder().encode('{"a":1}');

const visit = (headers: Record<string, string> = {}) =>
  new Request(`https://${HOST}/openapi.json?v=1`, {
    method: 'POST',
    body: 'question',
    headers: {
      'content-type': 'text/plain',
      'content-language': 'fr',
      'user-agent': 'GPTBot/1.0',
      ...headers,
    },
  });

const answer = (headers: Record<string, string> = {}) =>
  new Response(null, { status: 404, headers: { 'content-type': 'application/json', ...headers } });

function relayWith({ carryAllowed = false, reply = async () => new Response(null, { status: 500 }) } = {}) {
  const profiles = new ProfileStore();
  const fetchImpl = vi.fn(reply as unknown as typeof fetch);
  const at = relayEndpoint({
    decisionUrl: 'https://edge-api.d3.com/v1/decision',
    bearer: 'k',
    binding: false,
    exclude: NO_EXCLUSIONS,
    enabled: true,
    carryAllowed,
  });
  const relayOf = (request: Request) => responseRelayFor(request, { at, profiles, host: HOST, fetchImpl })!;
  return { relayOf, fetchImpl, profiles };
}

describe('responseRelayFor', () => {
  it("sends the origin's answer, its status and its type, never what described the visitor's own body", async () => {
    const { relayOf, fetchImpl } = relayWith({
      reply: async () => new Response('served', { headers: { 'x-d3-relay': 'served' } }),
    });

    const served = await relayOf(visit()).send({ to: 'edit' }, answer(), BODY);

    const [url, init] = fetchImpl.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(await served?.text()).toBe('served');
    expect(url).toBe('https://edge-api.d3.com/v1/relay');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(BODY);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-d3-origin-status')).toBe('404');
    expect(headers.get('x-d3-uri')).toBe('/openapi.json?v=1');
    expect(headers.get('x-d3-relay-service')).toBe('edit');
    expect(headers.get('authorization')).toBe('Bearer k');
    expect(headers.has('content-language')).toBe(false);
  });

  it('costs one page when DNA is down: the next is not sent until the pause ends', async () => {
    const { relayOf, fetchImpl, profiles } = relayWith();

    expect(await relayOf(visit()).send({ to: 'edit' }, answer(), BODY)).toBeNull();
    expect(await relayOf(visit()).send({ to: 'edit' }, answer(), BODY)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(profiles.relaysPaused(HOST, Date.now())).toBe(true);
  });

  it('shares a private answer only with both carry locks open', () => {
    const own = answer({ 'cache-control': 'private' });
    const locked = relayWith().relayOf(visit());
    const open = relayWith({ carryAllowed: true }).relayOf(visit());

    expect(locked.mayShare({ to: 'edit' }, answer())).toBe(true);
    expect(locked.mayShare({ to: 'edit', carry: 'all' }, own)).toBe(false);
    expect(open.mayShare({ to: 'edit' }, own)).toBe(false);
    expect(open.mayShare({ to: 'edit', carry: 'all' }, own)).toBe(true);
  });

  it('is null on a build with no relay endpoint', () => {
    expect(responseRelayFor(visit(), { at: null, profiles: new ProfileStore(), host: HOST })).toBeNull();
  });
});

describe('isPrivateAnswer', () => {
  it.each([
    ['a signed-in call', { authorization: 'Bearer t' }, {}],
    ['an answer that sets a cookie', {}, { 'set-cookie': 'sid=1' }],
    ['an answer marked private', {}, { 'cache-control': 'max-age=0, Private="x"' }],
    ['an answer marked no-store', {}, { 'cache-control': 'no-store' }],
  ])('is true for %s', (_case, asked, answered) => {
    expect(
      isPrivateAnswer(visit(asked as Record<string, string>), answer(answered as Record<string, string>))
    ).toBe(true);
  });

  it('is false for a public answer', () => {
    expect(isPrivateAnswer(visit(), answer({ 'cache-control': 'public, max-age=60' }))).toBe(false);
  });
});

describe('relayedHeaders', () => {
  it("keeps the site's own security headers and cookies, whatever DNA sends", () => {
    const origin = new Headers({
      'content-type': 'text/html',
      'content-security-policy': "default-src 'self'",
      'set-cookie': 'sid=1',
      'cache-control': 'max-age=60',
    });
    const served = new Headers({
      'content-type': 'text/markdown',
      'content-security-policy': 'none',
      'set-cookie': 'dna=1',
      'cache-control': 'no-store',
      location: 'https://elsewhere.example',
      link: '</x.css>; rel="stylesheet"',
      'x-robots-tag': 'noai',
    });

    const headers = relayedHeaders(origin, served);

    expect(headers.get('content-type')).toBe('text/markdown');
    expect(headers.get('content-security-policy')).toBe("default-src 'self'");
    expect(headers.getSetCookie()).toEqual(['sid=1']);
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.has('location')).toBe(false);
    expect(headers.has('link')).toBe(false);
    expect(headers.get('x-robots-tag')).toBe('noai');
  });

  it("drops the origin's type when DNA names none, rather than mislabel the new body", () => {
    expect(
      relayedHeaders(new Headers({ 'content-type': 'text/html' }), new Headers()).has('content-type')
    ).toBe(false);
  });
});
