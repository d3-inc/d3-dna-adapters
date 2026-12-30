import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_EXCLUSIONS } from './forward-all';
import {
  canFallBackToOrigin,
  forwardAuthRelayAnswer,
  relayEndpoint,
  relayRequestHeaders,
  relayToDna,
  servedAnswer,
  servedByRelay,
  type RelayEndpointOptions,
} from './relay';
import { ProfileStore } from './profile-store';
import type { RelayTarget } from '../types';
import vectors from '../vectors/relay.json';

const BINDING_DECISION_URL = 'https://policy-worker.invalid/v1/decision';

function endpointWith(options: Partial<RelayEndpointOptions> = {}) {
  return relayEndpoint({
    decisionUrl: 'https://edge-api.d3.com/v1/decision',
    bearer: 'k',
    binding: false,
    exclude: NO_EXCLUSIONS,
    enabled: true,
    carryAllowed: false,
    ...options,
  });
}

const ENDPOINT = endpointWith({ bearer: 'd3_k_test' })!;

function visit(init: RequestInit = {}) {
  return new Request('https://shop.example/mcp?x=1', {
    method: 'POST',
    body: '{"jsonrpc":"2.0"}',
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: 'Basic c2l0ZTpwYXNz',
      cookie: 'session=abc; __Host-d3pay=pay123',
      'x-d3-method': 'DELETE',
      'x-d3-relay-service': 'admin',
      connection: 'keep-alive',
      'user-agent': 'GPTBot/1.0',
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

describe('relayEndpoint', () => {
  it('sits beside the decision URL, over HTTPS only, and is off when the site switches relay off', () => {
    expect(ENDPOINT.url).toBe('https://edge-api.d3.com/v1/relay');
    expect(endpointWith({ decisionUrl: 'http://edge-api.d3.com/v1/decision' })).toBeNull();
    expect(endpointWith({ enabled: false })).toBeNull();
  });

  it('refuses a decision URL that carries a user or password', () => {
    expect(endpointWith({ decisionUrl: 'https://user:pass@edge-api.d3.com/v1/decision' })).toBeNull();
    expect(endpointWith({ decisionUrl: 'https://user@edge-api.d3.com/v1/decision' })).toBeNull();
  });

  it('is off with no key, unless the policy worker is a service binding', () => {
    expect(endpointWith({ bearer: undefined })).toBeNull();
    expect(endpointWith({ bearer: '' })).toBeNull();
    expect(endpointWith({ bearer: undefined, binding: true })?.url).toBe('https://edge-api.d3.com/v1/relay');
  });

  it('carries no key on a service binding', () => {
    const bound = endpointWith({ decisionUrl: BINDING_DECISION_URL, bearer: undefined, binding: true })!;

    expect(relayRequestHeaders(visit(), bound, { to: 'mcp' }).has('authorization')).toBe(false);
  });
});

describe('relayRequestHeaders', () => {
  it("keeps the site's credentials and framing headers back, and replaces any of ours the visitor sent", () => {
    const headers = relayRequestHeaders(visit(), ENDPOINT, { to: 'mcp' }, '203.0.113.7');

    expect(headers.get('authorization')).toBe('Bearer d3_k_test');
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('connection')).toBe(false);
    expect(headers.get('x-d3-method')).toBe('POST');
    expect(headers.get('x-d3-relay-service')).toBe('mcp');
    expect(headers.get('x-d3-host')).toBe('shop.example');
    expect(headers.get('x-d3-uri')).toBe('/mcp?x=1');
    expect(headers.get('x-d3-real-ip')).toBe('203.0.113.7');
    expect(headers.get('user-agent')).toBe('GPTBot/1.0');
    expect(headers.get('d3pay-session')).toBe('pay123');
  });

  it('never sends a platform credential or the MCP key header', () => {
    const headers = relayRequestHeaders(
      visit({
        headers: {
          'cf-access-jwt-assertion': 'jwt',
          'cf-access-client-secret': 'secret',
          'x-vercel-oidc-token': 'oidc',
          'mcp-param-dna-key': 'key',
        },
      }),
      ENDPOINT,
      { to: 'mcp' }
    );

    for (const name of [
      'cf-access-jwt-assertion',
      'cf-access-client-secret',
      'x-vercel-oidc-token',
      'mcp-param-dna-key',
    ]) {
      expect(headers.has(name)).toBe(false);
    }
  });

  it('keeps back a header that reads like a credential unless both locks are open, but not the MCP session', () => {
    const request = visit({ headers: { 'x-api-key': 'k', 'x-partner': 'p', 'mcp-session-id': 's' } });
    const sent = relayRequestHeaders(request, ENDPOINT, { to: 'mcp' });
    expect(sent.has('x-api-key')).toBe(false);
    expect(sent.get('x-partner')).toBe('p');
    expect(sent.get('mcp-session-id')).toBe('s');

    const open = endpointWith({ carryAllowed: true })!;
    expect(relayRequestHeaders(request, open, { to: 'mcp', carry: 'all' }).get('x-api-key')).toBe('k');
    expect(relayRequestHeaders(request, open, { to: 'mcp' }).has('x-api-key')).toBe(false);
  });

  it('keeps back every name the site excludes', () => {
    const kept = endpointWith({ exclude: { headers: ['user-agent'], cookies: [] } })!;

    expect(relayRequestHeaders(visit(), kept, { to: 'mcp' }).has('user-agent')).toBe(false);
  });
});

describe('servedAnswer', () => {
  it('serves only an answer the endpoint marks served, without the marker or hop-by-hop headers', () => {
    const served = servedAnswer(
      new Response('ok', {
        status: 201,
        headers: { 'x-d3-relay': 'served', 'content-type': 'text/plain', connection: 'close' },
      })
    );

    expect(served?.status).toBe(201);
    expect(served?.headers.has('x-d3-relay')).toBe(false);
    expect(served?.headers.has('connection')).toBe(false);
    expect(served?.headers.get('x-d3-edge')).toBe('relay');
  });

  it('never shows an auth error, a gateway page or a refusal', () => {
    expect(servedAnswer(new Response('{"error":"invalid_key"}', { status: 401 }))).toBeNull();
    expect(
      servedAnswer(new Response(null, { status: 421, headers: { 'x-d3-relay': 'refused' } }))
    ).toBeNull();
  });
});

describe('relayToDna', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the method and body on, and fails when the budget runs out', async () => {
    const seen: { method?: string; body?: string } = {};
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen.method = init?.method;
      seen.body = await new Response(init?.body).text();
      return new Response('done', { headers: { 'x-d3-relay': 'served' } });
    }) as unknown as typeof fetch;
    const served = await relayToDna(visit(), ENDPOINT, { to: 'mcp' }, { fetchImpl });

    vi.useFakeTimers();
    const hanging = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    ) as unknown as typeof fetch;
    const pending = relayToDna(visit(), ENDPOINT, { to: 'mcp', budgetMs: 1_000 }, { fetchImpl: hanging });
    await vi.advanceTimersByTimeAsync(1_000);
    const late = await pending;

    expect(await served?.text()).toBe('done');
    expect(seen).toEqual({ method: 'POST', body: '{"jsonrpc":"2.0"}' });
    expect(late).toBeNull();
  });
});

describe('canFallBackToOrigin', () => {
  it('falls back unless told not to, and only for a request whose body was never sent', () => {
    expect(canFallBackToOrigin('GET', { to: 'x', onFail: 'origin' })).toBe(true);
    expect(canFallBackToOrigin('HEAD', { to: 'x' })).toBe(true);
    expect(canFallBackToOrigin('GET', { to: 'x', onFail: 'error' })).toBe(false);
    expect(canFallBackToOrigin('POST', { to: 'x', onFail: 'origin' })).toBe(false);
  });
});

describe('carry', () => {
  const locked = endpointWith({ carryAllowed: false })!;
  const open = endpointWith({ carryAllowed: true })!;

  it("sends the site's Authorization and cookies only with both locks open", () => {
    const carried = relayRequestHeaders(visit(), open, { to: 'markdown', carry: 'all' });

    expect(carried.get('cookie')).toBe('session=abc');
    expect(carried.get('d3pay-session')).toBe('pay123');
    expect(relayRequestHeaders(visit(), open, { to: 'markdown' }).has('cookie')).toBe(false);
    expect(relayRequestHeaders(visit(), locked, { to: 'markdown', carry: 'all' }).has('cookie')).toBe(false);
  });

  it('carries the visitor Authorization under its own name, beside our key', () => {
    const headers = relayRequestHeaders(visit(), open, { to: 'markdown', carry: 'all' });

    expect(headers.get('authorization')).toBe('Bearer k');
    expect(headers.get('x-d3-carry-authorization')).toBe('Basic c2l0ZTpwYXNz');
    expect(relayRequestHeaders(visit(), open, { to: 'markdown' }).has('x-d3-carry-authorization')).toBe(
      false
    );
  });

  it('still keeps back framing and excluded names when it carries', () => {
    const kept = endpointWith({ exclude: { headers: ['cookie'], cookies: [] }, carryAllowed: true })!;
    const headers = relayRequestHeaders(visit(), kept, { to: 'markdown', carry: 'all' });

    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('connection')).toBe(false);
    expect(headers.get('authorization')).toBe('Bearer k');
  });

  it('never carries a cookie the site keeps back', () => {
    const kept = endpointWith({ exclude: { headers: [], cookies: ['secret_sid'] }, carryAllowed: true })!;
    const headers = relayRequestHeaders(visit({ headers: { cookie: 'secret_sid=x; a=1' } }), kept, {
      to: 'markdown',
      carry: 'all',
    });

    expect(headers.get('cookie')).toBe('a=1');
  });

  it('drops a carry authorization the visitor forged, and carries none on a service binding', () => {
    const forged = relayRequestHeaders(
      visit({ headers: { 'x-d3-carry-authorization': 'Bearer stolen' } }),
      open,
      {
        to: 'markdown',
      }
    );
    const bound = endpointWith({
      decisionUrl: BINDING_DECISION_URL,
      bearer: undefined,
      binding: true,
      carryAllowed: true,
    })!;

    expect(forged.has('x-d3-carry-authorization')).toBe(false);
    expect(relayRequestHeaders(visit(), bound, { to: 'markdown', carry: 'all' }).has('authorization')).toBe(
      false
    );
  });
});

describe('forwardAuthRelayAnswer', () => {
  it('passes to the origin, naming the service for a build that can relay', async () => {
    const answer = forwardAuthRelayAnswer('GET', { to: 'markdown' }, undefined);

    expect(answer.status).toBe(200);
    expect(answer.headers.get('x-d3-edge')).toBe('pass');
    expect(answer.headers.get('x-d3-relay-to')).toBe('markdown');
    expect(answer.headers.get('x-d3-relay-fallback')).toBe('origin');
    expect(await answer.text()).toBe('');
  });

  it('allows no fallback once a body was sent', () => {
    const answer = forwardAuthRelayAnswer('POST', { to: 'markdown', onFail: 'origin' }, undefined);

    expect(answer.status).toBe(200);
    expect(answer.headers.has('x-d3-relay-fallback')).toBe(false);
  });

  it('answers 502 under onFail error, which a build that cannot relay returns as it came', async () => {
    for (const method of ['GET', 'POST']) {
      const answer = forwardAuthRelayAnswer(method, { to: 'markdown', onFail: 'error' }, undefined);

      expect(answer.status).toBe(502);
      expect(answer.headers.get('x-d3-edge')).toBe('fail-closed');
      expect(answer.headers.get('cache-control')).toBe('no-store');
      expect(answer.headers.get('x-d3-relay-to')).toBe('markdown');
      expect(answer.headers.has('x-d3-relay-fallback')).toBe(false);
      expect(await answer.json()).toEqual({ error: 'relay_unavailable' });
    }
  });

  it("carries a settled payment's receipt and cookies on both answers, as the forward-auth pass does", () => {
    const payment = {
      headers: { 'payment-receipt': 'r', 'x-d3-edge': 'payment-stub' },
      setCookies: ['__Host-d3pay=s; Path=/; Secure', 'v=1'],
    };
    for (const onFail of ['error', 'origin'] as const) {
      const answer = forwardAuthRelayAnswer('GET', { to: 'markdown', onFail }, payment);

      expect(answer.headers.get('payment-receipt')).toBe('r');
      expect(answer.headers.get('x-d3-set-cookie-1')).toBe('__Host-d3pay=s; Path=/; Secure');
      expect(answer.headers.get('x-d3-set-cookie-2')).toBe('v=1');
      expect(answer.headers.get('x-d3-edge')).toBe(onFail === 'error' ? 'fail-closed' : 'pass');
      expect(answer.headers.has('set-cookie')).toBe(false);
    }
  });
});

describe('servedByRelay', () => {
  const HOST = 'a.example';

  function storeHoldingAProfile(): ProfileStore {
    const profiles = new ProfileStore();
    profiles.remember(HOST, { id: 'p', ttlSeconds: 300, rules: [] }, Date.now());
    return profiles;
  }

  it.each([
    ['the endpoint is down', () => Promise.reject(new Error('down'))],
    ['the endpoint refuses', () => Promise.resolve(new Response(null, { status: 421 }))],
  ])('pauses the host relays and keeps its profile when %s', async (_case, answer) => {
    const profiles = storeHoldingAProfile();
    const notServed = vi.fn();
    const relay = { at: ENDPOINT, profiles, host: HOST, fetchImpl: answer as typeof fetch, notServed };

    expect(await servedByRelay(visit(), { to: 'markdown' }, relay)).toBeNull();
    expect(notServed).toHaveBeenCalledWith('markdown');
    expect(profiles.relaysPaused(HOST, Date.now())).toBe(true);
    expect(profiles.current(HOST, Date.now())?.id).toBe('p');
  });

  it('fails without a call, and without a pause, when the build cannot relay', async () => {
    const profiles = storeHoldingAProfile();

    expect(await servedByRelay(visit(), { to: 'markdown' }, { at: null, profiles, host: HOST })).toBeNull();
    expect(profiles.relaysPaused(HOST, Date.now())).toBe(false);
  });
});

describe('the shared relay cases', () => {
  it.each(vectors.requests.map((test) => [test.name, test] as const))('sends: %s', (_, test) => {
    const request = new Request(`https://www.example.com${test.uri}`, {
      method: test.method,
      headers: test.headers as unknown as Record<string, string>,
    });
    const endpoint = { ...ENDPOINT, exclude: test.exclude, carryAllowed: test.carryAllowed };

    const sent = Object.fromEntries(
      relayRequestHeaders(request, endpoint, test.target as RelayTarget, '203.0.113.7')
    );

    expect(sent).toEqual({ ...test.sent, authorization: sent.authorization });
  });

  it.each(vectors.answers.map((test) => [test.name, test] as const))('answers: %s', (_, test) => {
    const headers = test.headers as unknown as Record<string, string>;
    const served = servedAnswer(new Response(null, { status: test.status, headers }));

    expect(served === null).toBe(test.served === null);
    for (const [name, value] of Object.entries(test.served ?? {})) {
      expect(served?.headers.get(name)).toBe(value);
    }
  });

  it.each(vectors.fallbacks)('a failed $method with onFail $onFail may reach the origin: $origin', (test) => {
    const target = {
      to: 'markdown',
      ...(test.onFail === null ? {} : { onFail: test.onFail }),
    } as RelayTarget;

    expect(canFallBackToOrigin(test.method, target)).toBe(test.origin);
  });
});
