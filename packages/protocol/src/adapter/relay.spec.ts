import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_EXCLUSIONS } from './forward-all';
import {
  canFallBackToOrigin,
  forwardAuthRelayAnswer,
  relayEndpoint,
  relayForHost,
  relayOutcomeOf,
  relayRequestHeaders,
  relayToDna,
  type RelayEndpointOptions,
} from './relay';
import { ProfileStore } from './profile-store';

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

  it('keeps back every name the site excludes', () => {
    const kept = endpointWith({ exclude: { headers: ['user-agent'], cookies: [] } })!;

    expect(relayRequestHeaders(visit(), kept, { to: 'mcp' }).has('user-agent')).toBe(false);
  });
});

describe('relayOutcomeOf', () => {
  it('serves only an answer the endpoint marks served, without the marker or hop-by-hop headers', () => {
    const outcome = relayOutcomeOf(
      new Response('ok', {
        status: 201,
        headers: { 'x-d3-relay': 'served', 'content-type': 'text/plain', connection: 'close' },
      })
    );

    expect(outcome.kind).toBe('served');
    const served = outcome.kind === 'served' ? outcome.response : null;
    expect(served?.status).toBe(201);
    expect(served?.headers.has('x-d3-relay')).toBe(false);
    expect(served?.headers.has('connection')).toBe(false);
    expect(served?.headers.get('x-d3-edge')).toBe('relay');
  });

  it("never shows an auth error or gateway page, and reads the endpoint's refusal as declined", () => {
    expect(relayOutcomeOf(new Response('{"error":"invalid_key"}', { status: 401 })).kind).toBe('failed');
    expect(
      relayOutcomeOf(new Response(null, { status: 421, headers: { 'x-d3-relay': 'declined' } })).kind
    ).toBe('declined');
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

    expect(served.kind).toBe('served');
    expect(seen).toEqual({ method: 'POST', body: '{"jsonrpc":"2.0"}' });
    expect(late.kind).toBe('failed');
  });
});

describe('canFallBackToOrigin', () => {
  it('falls back only when asked, and only for a request whose body was never sent', () => {
    expect(canFallBackToOrigin('GET', { to: 'x', onFail: 'origin' })).toBe(true);
    expect(canFallBackToOrigin('HEAD', { to: 'x', onFail: 'origin' })).toBe(true);
    expect(canFallBackToOrigin('GET', { to: 'x' })).toBe(false);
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
  it('passes a relay a build cannot run to the origin, naming the service for one that can', async () => {
    for (const [method, target] of [
      ['POST', { to: 'markdown', onFail: 'origin' as const }],
      ['GET', { to: 'markdown' }],
      ['GET', { to: 'markdown', onFail: 'error' as const }],
    ] as const) {
      const answer = forwardAuthRelayAnswer(method, target, undefined);

      expect(answer.status).toBe(200);
      expect(answer.headers.get('x-d3-edge')).toBe('pass');
      expect(answer.headers.get('x-d3-relay-to')).toBe('markdown');
      expect(answer.headers.has('x-d3-relay-fallback')).toBe(false);
      expect(await answer.text()).toBe('');
    }
  });

  it('lets a failed relay fall back to the origin only for a bodiless request whose step allows it', () => {
    for (const method of ['GET', 'HEAD']) {
      const answer = forwardAuthRelayAnswer(method, { to: 'markdown', onFail: 'origin' }, undefined);

      expect(answer.status).toBe(200);
      expect(answer.headers.get('x-d3-relay-fallback')).toBe('origin');
    }
  });

  it('answers a must relay 502 step_unavailable, which a build that cannot relay returns as it came', async () => {
    for (const method of ['GET', 'POST']) {
      const answer = forwardAuthRelayAnswer(
        method,
        { to: 'markdown', onFail: 'origin', must: true },
        undefined
      );

      expect(answer.status).toBe(502);
      expect(answer.headers.get('x-d3-edge')).toBe('fail-closed');
      expect(answer.headers.get('cache-control')).toBe('no-store');
      expect(answer.headers.get('x-d3-relay-to')).toBe('markdown');
      expect(answer.headers.has('x-d3-relay-fallback')).toBe(false);
      expect(await answer.json()).toEqual({ error: 'step_unavailable' });
    }
  });

  it("carries a settled payment's receipt and cookies on both answers, as the forward-auth pass does", () => {
    const payment = {
      headers: { 'payment-receipt': 'r', 'x-d3-edge': 'payment-stub' },
      setCookies: ['__Host-d3pay=s; Path=/; Secure', 'v=1'],
    };
    for (const must of [true, false]) {
      const answer = forwardAuthRelayAnswer('GET', { to: 'markdown', must }, payment);

      expect(answer.headers.get('payment-receipt')).toBe('r');
      expect(answer.headers.get('x-d3-set-cookie-1')).toBe('__Host-d3pay=s; Path=/; Secure');
      expect(answer.headers.get('x-d3-set-cookie-2')).toBe('v=1');
      expect(answer.headers.get('x-d3-edge')).toBe(must ? 'fail-closed' : 'pass');
      expect(answer.headers.has('set-cookie')).toBe(false);
    }
  });
});

describe('relayForHost', () => {
  const target = { to: 'markdown' };
  const answering = (response: Response | Error) =>
    (async () => {
      if (response instanceof Error) throw response;

      return response;
    }) as typeof fetch;

  function store(): ProfileStore {
    const profiles = new ProfileStore();
    profiles.remember('a.example', { id: 'p', ttlSeconds: 300, rules: [] }, Date.now());
    return profiles;
  }

  it('drops the host profile when the endpoint declines the relay', async () => {
    const profiles = store();
    const declined = new Response(null, { status: 421, headers: { 'x-d3-relay': 'declined' } });
    const fetchImpl = answering(declined);
    const outcome = await relayForHost(visit(), target, {
      at: ENDPOINT,
      profiles,
      host: 'a.example',
      fetchImpl,
    });

    expect(outcome.kind).toBe('declined');
    expect(profiles.current('a.example', Date.now())).toBeNull();
  });

  it('pauses the host relays, and keeps its profile, when a relay fails', async () => {
    const profiles = store();
    const fetchImpl = answering(new Error('down'));
    const outcome = await relayForHost(visit(), target, {
      at: ENDPOINT,
      profiles,
      host: 'a.example',
      fetchImpl,
    });

    expect(outcome.kind).toBe('failed');
    expect(profiles.relaysPaused('a.example', Date.now())).toBe(true);
    expect(profiles.current('a.example', Date.now())?.id).toBe('p');
  });

  it('fails without a call, and without a pause, when the build cannot relay', async () => {
    const profiles = store();
    const outcome = await relayForHost(visit(), target, { at: null, profiles, host: 'a.example' });

    expect(outcome.kind).toBe('failed');
    expect(profiles.relaysPaused('a.example', Date.now())).toBe(false);
  });
});
