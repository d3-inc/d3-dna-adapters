import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import snippetDefault, { createSnippet, dnaEndpoint, type SnippetConfig } from './snippet.js';
import { extractPayload } from '../packages/protocol/src/adapter/extract';
import { NO_EXCLUSIONS } from '../packages/protocol/src/adapter/forward-all';
import type { ClientDecision, RequestPayload } from '../packages/protocol/src/types';
import planVectors from '../packages/protocol/src/vectors/plan-parse.json';

// A 22-char base64url id, the shape `generateVisitorId` mints.
const VISITOR_ID = 'v'.repeat(22);

const POLICY_URL = 'https://edge-api.d3.com/v1/decision';
const KEY = 'd3_k_' + 'a'.repeat(43) + 'AAAAAA';

const BASE_CONFIG: SnippetConfig = {
  apiKey: KEY,
  timeoutMs: 1000,
  paymentTimeoutMs: 5000,
  failMode: 'open',
  sampleRate: 1,
  alwaysSampleSigned: false,
};

// Shape only — the signature over it is the worker's to check, never the snippet's.
const HANDOFF = `${'a'.repeat(22)}.${'b'.repeat(43)}`;

const SESSION = 'c'.repeat(43);

// The browser-check pass: a signed bearer the same shape and length as the session's.
const PASS = `${Date.now()}.${'d'.repeat(43)}`.slice(0, 56);

afterEach(() => {
  vi.unstubAllGlobals();
});

interface FetchLog {
  policyCalls: { headers: Headers; payload: RequestPayload }[];
  originCalls: Request[];
  otherCalls: string[];
}

function stubOutbound(
  decision: ClientDecision | { status: number } | 'hang',
  originInit?: ResponseInit
): FetchLog {
  const log: FetchLog = { policyCalls: [], originCalls: [], otherCalls: [] };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === POLICY_URL) {
      if (decision === 'hang') {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }

      if ('status' in decision && !('action' in decision)) {
        return new Response('boom', { status: decision.status });
      }

      log.policyCalls.push({
        headers: request.headers,
        payload: (await request.json()) as RequestPayload,
      });
      return Response.json(decision);
    }

    // The snippet passes through via fetch(request): a Request input is the origin.
    if (input instanceof Request) {
      log.originCalls.push(request);
      return new Response('origin says hi', { status: 200, ...originInit });
    }

    log.otherCalls.push(request.url);
    return new Response(null, { status: 500 });
  });
  return log;
}

function siteRequest(init?: RequestInit & { url?: string }): Request {
  return new Request(init?.url ?? 'https://ai.d3.com/page?x=1', {
    headers: { 'user-agent': 'GPTBot/1.0', 'cf-connecting-ip': '203.0.113.7' },
    ...init,
    // Node's fetch (undici) requires duplex when a request carries a body;
    // the Workers runtime does not — harmless there.
    ...(init?.body ? { duplex: 'half' } : {}),
  } as RequestInit);
}

function run(request: Request, overrides?: Partial<SnippetConfig>): Promise<Response> {
  return createSnippet({ ...BASE_CONFIG, ...overrides }).fetch(request);
}

describe('enforcement', () => {
  it('should proxy to origin on pass and tag the response', async () => {
    const log = stubOutbound({ action: 'pass', policyAction: 'log-only' });
    const res = await run(siteRequest());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('origin says hi');
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.originCalls).toHaveLength(1);

    const call = log.policyCalls[0];
    expect(call.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(call.headers.get('dna-adapter')).toBe('snippet:2.4.0');
    expect(call.payload).toMatchObject({
      method: 'GET',
      url: '/page?x=1',
      host: 'ai.d3.com',
      ip: '203.0.113.7',
    });
    expect(call.payload.headers['user-agent']).toBe('GPTBot/1.0');
    expect(call.payload.requestId).toBeTruthy();
  });

  it('should return a machine-readable 403 on block without touching the origin', async () => {
    const log = stubOutbound({
      action: 'block',
      policyAction: 'block',
      ruleId: 'block:gptbot',
      verdict: { verified: false, tier: 'derived', reason: 'no-signature', identity: 'gptbot' },
    });
    const res = await run(siteRequest());

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      blocked: true,
      ruleId: 'block:gptbot',
      tier: 'derived',
      identity: 'gptbot',
    });
    expect(res.headers.get('x-d3-edge')).toBe('block');
    expect(log.originCalls).toHaveLength(0);
  });
});

describe('content-digest attestation', () => {
  // sha-256("hello"), the fixed vector the recompute must produce.
  const HELLO_DIGEST = 'sha-256=:LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=:';
  const EMPTY_DIGEST = 'sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:';

  it("should overwrite the client's claimed digest with the real body's", async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({ method: 'POST', body: 'hello', headers: { 'content-digest': 'sha-256=:forged=:' } })
    );
    expect(log.policyCalls[0].payload.headers['content-digest']).toBe(HELLO_DIGEST);
  });

  it('should not let an empty body smuggle a forged digest through', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ method: 'POST', headers: { 'content-digest': 'sha-256=:forged=:' } }));
    expect(log.policyCalls[0].payload.headers['content-digest']).toBe(EMPTY_DIGEST);
  });

  it('should strip the claim instead of hashing a body past the memory cap', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({
        method: 'POST',
        body: 'x'.repeat(1_000_001),
        headers: { 'content-digest': 'sha-256=:forged=:' },
      })
    );
    expect(log.policyCalls[0].payload.headers['content-digest']).toBeUndefined();
  });

  it('should add no digest to a body-less request without a claim', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest());
    expect(log.policyCalls[0].payload.headers['content-digest']).toBeUndefined();
  });
});

describe('D3 Pay', () => {
  afterEach(() => vi.restoreAllMocks());

  // The snippet never decodes a credential, so the budget it picks is the only
  // observable sign that it recognized one.
  function recordBudgets(): number[] {
    const budgets: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      budgets.push(ms);
      return real(ms);
    });
    return budgets;
  }

  it('should forward the pay cookie under its own name, never in the jar', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { cookie: `sid=abc; __Host-d3pay=${SESSION}; theme=dark` } }));

    const { headers, cookies } = log.policyCalls[0].payload;
    expect(headers['d3pay-session']).toBe(SESSION);
    // The raw header never travels, and the credential is not repeated in the map.
    expect(headers['cookie']).toBeUndefined();
    expect(cookies?.['__Host-d3pay']).toBeUndefined();
  });

  it('should forward the browser-check pass as d3pay-person, and declare the revision that carries it', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({ headers: { cookie: `sid=abc; __Host-d3person=${PASS}; __Host-d3pay=${SESSION}` } })
    );

    const { payload } = log.policyCalls[0];
    expect(payload.headers['d3pay-person']).toBe(PASS);
    expect(payload.headers['d3pay-session']).toBe(SESSION);
    expect(payload.headers['cookie']).toBeUndefined();
    expect(payload.adapterSet).toBe(2);
  });

  it('should keep the pass off the origin, cookie and header alike', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { cookie: `__Host-d3person=${PASS}; theme=dark` } }));

    const origin = log.originCalls[0];
    expect(origin.headers.get('cookie')).toBe('theme=dark');
    expect(origin.headers.get('d3pay-person')).toBeNull();
  });

  it('should strip every param of ours before the origin, not just the handoff', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({
        url: `https://ai.d3.com/page?a=1&d3pay_handoff=${HANDOFF}&d3pay_browser=eyJ4IjoxfQ&d3pay_check=1`,
      })
    );

    expect(log.originCalls[0].url).toBe('https://ai.d3.com/page?a=1');
  });

  it('should leave the pass out of the payment budget: it buys access, never payment', async () => {
    const budgets = recordBudgets();
    stubOutbound({ action: 'pass' });

    await run(siteRequest({ headers: { cookie: `__Host-d3person=${PASS}` } }));

    expect(budgets).toEqual([1000]);
  });

  it('should spend the payment budget on a credential and the hot-path budget otherwise', async () => {
    const budgets = recordBudgets();
    stubOutbound({ action: 'pass' });

    await run(siteRequest());
    await run(siteRequest({ headers: { cookie: `__Host-d3pay=${SESSION}` } }));
    await run(siteRequest({ headers: { 'payment-authorization': `Payment ${HANDOFF}` } }));
    // A redemption carries its credential on the URL and nowhere else.
    await run(siteRequest({ url: `https://ai.d3.com/page?d3pay_handoff=${HANDOFF}` }));

    expect(budgets).toEqual([1000, 5000, 5000, 5000]);
  });

  it('should forward an MPP-sized credential and drop one past its cap', async () => {
    const log = stubOutbound({ action: 'pass' });
    const mpp = 'Payment ' + 'a'.repeat(4096 - 'Payment '.length);

    await run(siteRequest({ headers: { 'payment-authorization': mpp } }));
    await run(siteRequest({ headers: { 'payment-authorization': mpp + 'a' } }));

    expect(log.policyCalls[0].payload.headers['payment-authorization']).toBe(mpp);
    expect(log.policyCalls[1].payload.headers['payment-authorization']).toBeUndefined();
  });

  it('should render the 402 the worker handed it, without reaching the origin', async () => {
    const body = JSON.stringify({ error: 'handoff_pending', payUrl: 'https://pay.d3.com/pay?handoff=x' });
    const log = stubOutbound({
      action: 'pass',
      payment: {
        status: 402,
        headers: { 'www-authenticate': 'Payment realm="ai.d3.com", method="d3-pay"' },
        body,
      },
    });
    const res = await run(siteRequest());

    expect(res.status).toBe(402);
    expect(await res.text()).toBe(body);
    expect(res.headers.get('www-authenticate')).toBe('Payment realm="ai.d3.com", method="d3-pay"');
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-d3-edge')).toBe('payment-required');
    expect(log.originCalls).toHaveLength(0);
  });

  it('should answer the check with its pass and a visitor id, each a Set-Cookie of its own', async () => {
    const log = stubOutbound({
      action: 'pass',
      payment: {
        status: 302,
        headers: { location: 'https://dna.d3.com/check', 'set-cookie': '__Host-d3person=p; Path=/' },
        setCookies: [`__Host-d3visitor=${VISITOR_ID}; Path=/`],
      },
    });
    const res = await run(siteRequest({ headers: { 'sec-fetch-mode': 'navigate' } }));

    expect(res.status).toBe(302);
    expect(res.headers.getSetCookie()).toEqual([
      '__Host-d3person=p; Path=/',
      `__Host-d3visitor=${VISITOR_ID}; Path=/`,
    ]);
    expect(log.originCalls).toHaveLength(0);
  });

  it('should forward a pass and a session up to 4096 characters', async () => {
    const log = stubOutbound({ action: 'pass' });
    const pass = 'p'.repeat(4096);
    const session = 's'.repeat(4096);
    await run(siteRequest({ headers: { cookie: `__Host-d3person=${pass}; __Host-d3pay=${session}` } }));

    expect(log.policyCalls[0].payload.headers['d3pay-person']).toBe(pass);
    expect(log.policyCalls[0].payload.headers['d3pay-session']).toBe(session);
  });

  it('should send a navigating browser to the pay app without a JSON type on the redirect', async () => {
    const log = stubOutbound({
      action: 'pass',
      payment: { status: 302, headers: { location: 'https://pay.d3.com/pay?handoff=x' } },
    });
    const res = await run(siteRequest({ headers: { 'sec-fetch-mode': 'navigate' } }));

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://pay.d3.com/pay?handoff=x');
    expect(res.headers.get('content-type')).toBeNull();
    expect(res.headers.get('x-d3-edge')).toBe('payment-redirect');
    expect(log.originCalls).toHaveLength(0);
  });

  it('should drop a payment header the worker could not have authored', async () => {
    stubOutbound({
      action: 'pass',
      payment: { status: 402, headers: { 'bad name': 'x', 'x-ok': 'fine', 'x-crlf': 'a\r\nb' } },
    });
    const res = await run(siteRequest());

    expect(res.headers.get('x-ok')).toBe('fine');
    expect(res.headers.get('x-crlf')).toBeNull();
  });

  it('should answer 502 rather than fall open when a paying request gets no decision', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = stubOutbound({ status: 500 });
    const res = await run(siteRequest({ headers: { cookie: `__Host-d3pay=${SESSION}` } }));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'payment_unavailable' });
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(log.originCalls).toHaveLength(0);
  });

  it('should answer 502 for a timed-out redemption carrying its handoff on the URL', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = stubOutbound('hang');
    const res = await run(siteRequest({ url: `https://ai.d3.com/page?d3pay_handoff=${HANDOFF}` }), {
      paymentTimeoutMs: 20,
    });

    expect(res.status).toBe(502);
    expect(log.originCalls).toHaveLength(0);
  });

  it('should let no credential reach the origin: header, cookie, or URL', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({
        url: `https://ai.d3.com/page?x=1&d3pay_handoff=${HANDOFF}`,
        headers: {
          cookie: `sid=abc; __Host-d3pay=${SESSION}`,
          'payment-authorization': `Payment ${HANDOFF}`,
          'x-payment': 'base64',
        },
      })
    );

    const origin = log.originCalls[0];
    expect(origin.url).toBe('https://ai.d3.com/page?x=1');
    expect(origin.headers.get('payment-authorization')).toBeNull();
    expect(origin.headers.get('x-payment')).toBeNull();
    // The site's own cookies survive; only ours is taken out.
    expect(origin.headers.get('cookie')).toBe('sid=abc');
  });

  it('should drop the Cookie header entirely when ours was the only one', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { cookie: `__Host-d3pay=${SESSION}` } }));
    expect(log.originCalls[0].headers.get('cookie')).toBeNull();
  });

  it("should append the session cookie to the origin's own Set-Cookie, never replace it", async () => {
    stubOutbound(
      {
        action: 'pass',
        payment: {
          headers: {
            'set-cookie': `__Host-d3pay=${SESSION}; Path=/; Secure; HttpOnly; SameSite=Lax`,
            'payment-receipt': 'eyJyZWZlcmVuY2UiOiJyIn0',
          },
        },
      },
      { headers: { 'set-cookie': 'sid=abc; Path=/' } }
    );
    const res = await run(siteRequest());

    expect(res.headers.getSetCookie()).toHaveLength(2);
    expect(res.headers.getSetCookie()[0]).toBe('sid=abc; Path=/');
    expect(res.headers.get('payment-receipt')).toBe('eyJyZWZlcmVuY2UiOiJyIn0');
    expect(res.headers.get('x-d3-edge')).toBe('pass');
  });

  it('should never leave a credential to the sample draw', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest({ headers: { cookie: `__Host-d3pay=${SESSION}` } }), {
      sampleRate: 0,
    });

    expect(log.policyCalls).toHaveLength(1);
    expect(res.headers.get('x-d3-edge')).toBe('pass');
  });

  it('should read a malformed handoff on the URL as ordinary traffic', async () => {
    const budgets = recordBudgets();
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ url: 'https://ai.d3.com/page?d3pay_handoff=nonsense' }));

    expect(budgets).toEqual([1000]);
    // Not a credential, but still our parameter: the origin never sees it.
    expect(log.originCalls[0].url).toBe('https://ai.d3.com/page');
  });
});

describe('fail-open (enforcement failure must never take the site down)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('should pass traffic when the policy worker errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = stubOutbound({ status: 500 });
    const res = await run(siteRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(log.originCalls).toHaveLength(1);
  });

  it('should still keep our credentials off the origin when it fails open', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = stubOutbound({ status: 500 });
    await run(
      siteRequest({
        url: `https://ai.d3.com/page?d3pay_browser=eyJ4IjoxfQ`,
        // No pay cookie: a paying request never falls open, it gets a 502.
        headers: { cookie: `__Host-d3person=${PASS}; theme=dark` },
      })
    );

    const origin = log.originCalls[0];
    expect(origin.headers.get('cookie')).toBe('theme=dark');
    expect(origin.url).toBe('https://ai.d3.com/page');
  });

  it('should pass traffic when the policy call exceeds its timeout budget', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = stubOutbound('hang');
    const res = await run(siteRequest(), { timeoutMs: 20 });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(log.originCalls).toHaveLength(1);
  });

  it('should pass traffic on an invalid decision body', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubOutbound({ action: 'self-destruct' } as unknown as ClientDecision);
    const res = await run(siteRequest());
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
  });

  it('should block instead when the site opted into fail-closed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = stubOutbound({ status: 500 });
    const res = await run(siteRequest(), { failMode: 'closed' });
    expect(res.status).toBe(403);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(log.originCalls).toHaveLength(0);
  });
});

describe('traffic sampling', () => {
  afterEach(() => vi.restoreAllMocks());

  it('should return an unsampled request untouched: no call, no header', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest(), { sampleRate: 0.05 });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('origin says hi');
    expect(res.headers.get('x-d3-edge')).toBeNull();
    expect(log.policyCalls).toHaveLength(0);
    expect(log.originCalls).toHaveLength(1);
  });

  it('should call and tag a request that wins the sample draw', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.01);
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest(), { sampleRate: 0.05 });
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls).toHaveLength(1);
  });

  it('should keep our credentials off the origin on a request it sampled out', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({
        url: `https://ai.d3.com/page?d3pay_browser=eyJ4IjoxfQ`,
        headers: { cookie: `__Host-d3person=${PASS}; theme=dark` },
      }),
      { sampleRate: 0 }
    );

    expect(log.policyCalls).toHaveLength(0);
    expect(log.originCalls[0].headers.get('cookie')).toBe('theme=dark');
    expect(log.originCalls[0].url).toBe('https://ai.d3.com/page');
  });

  it('should always sample signed requests when alwaysSampleSigned is set', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest({ headers: { 'signature-input': 'sig1=("@authority")' } }), {
      sampleRate: 0,
      alwaysSampleSigned: true,
    });
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls).toHaveLength(1);
  });

  it('should report the rate a drawn request was sampled at', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.01);
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest(), { sampleRate: 0.25 });
    expect(log.policyCalls[0].headers.get('x-d3-sample-rate')).toBe('0.25');
  });

  it('should draw and report a rate as 1/n, no lower than 1/1000', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.0008);
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest(), { sampleRate: 0.0005 });
    await run(siteRequest(), { sampleRate: 0.6 });
    expect(log.policyCalls.map((c) => c.headers.get('x-d3-sample-rate'))).toEqual(['0.001', '0.5']);
  });

  it('should report 1 for a paying request, whatever the rate', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.01);
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { cookie: `__Host-d3pay=${SESSION}` } }), { sampleRate: 0.25 });
    expect(log.policyCalls[0].headers.get('x-d3-sample-rate')).toBe('1');
  });

  it('should report 1 for a signed request when alwaysSampleSigned is set', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.01);
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { signature: 'sig1=:x:' } }), {
      sampleRate: 0.25,
      alwaysSampleSigned: true,
    });
    expect(log.policyCalls[0].headers.get('x-d3-sample-rate')).toBe('1');
  });

  it('should send no rate header when not sampling', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { cookie: `__Host-d3pay=${SESSION}` } }));
    await run(siteRequest());
    expect(log.policyCalls).toHaveLength(2);
    for (const call of log.policyCalls) expect(call.headers.has('x-d3-sample-rate')).toBe(false);
  });

  it('should never relay a visitor-sent rate', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.01);
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { 'x-d3-sample-rate': '0.001' } }), { sampleRate: 0.5 });
    expect(log.policyCalls[0].headers.get('x-d3-sample-rate')).toBe('0.5');
  });

  it('should not exempt signed requests from sampling by default', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest({ headers: { 'signature-input': 'sig1=("@authority")' } }), {
      sampleRate: 0,
    });
    expect(res.headers.get('x-d3-edge')).toBeNull();
    expect(log.policyCalls).toHaveLength(0);
    expect(log.originCalls).toHaveLength(1);
  });
});

describe('dnaEndpoint', () => {
  it('should call the default endpoint when the API key is all there is', () => {
    expect(dnaEndpoint({ ...BASE_CONFIG })).toBe(POLICY_URL);
  });

  it('should stay off with no key and no endpoint, on an empty endpoint, and on enabled: false', () => {
    expect(dnaEndpoint({ ...BASE_CONFIG, apiKey: undefined })).toBeUndefined();
    expect(dnaEndpoint({ ...BASE_CONFIG, endpoint: '' })).toBeUndefined();
    expect(dnaEndpoint({ ...BASE_CONFIG, enabled: false })).toBeUndefined();
  });

  it("should turn off on a pasted string 'false', as the npm adapters do", () => {
    expect(dnaEndpoint({ ...BASE_CONFIG, enabled: 'false' as unknown as boolean })).toBeUndefined();
  });

  it('should run a CONFIG pasted with the earlier names exactly as before', () => {
    const legacy = { ...BASE_CONFIG, apiKey: undefined, policyWorkerUrl: POLICY_URL, adapterKey: KEY };
    expect(dnaEndpoint(legacy)).toBe(POLICY_URL);
    expect(dnaEndpoint({ ...legacy, policyWorkerUrl: '' })).toBeUndefined();
    expect(dnaEndpoint({ ...legacy, policyWorkerUrl: undefined })).toBeUndefined();
  });
});

describe('snippet-specific behavior', () => {
  it('should pass straight through on an empty endpoint', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest(), { endpoint: '' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(log.policyCalls).toHaveLength(0);
    expect(log.originCalls).toHaveLength(1);
  });

  it('should pass straight through under enabled: false', async () => {
    const log = stubOutbound({ action: 'block' });
    const res = await run(siteRequest(), { enabled: false });
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(log.policyCalls).toHaveLength(0);
  });

  it("should send an earlier CONFIG's adapterKey as the bearer", async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest(), { apiKey: undefined, policyWorkerUrl: POLICY_URL, adapterKey: KEY });
    expect(log.policyCalls[0].headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it("should not let an empty apiKey hide an earlier CONFIG's adapterKey", async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest(), { apiKey: '', policyWorkerUrl: POLICY_URL, adapterKey: KEY });
    expect(log.policyCalls[0].headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('should make no subrequests beyond the decision call and the origin', async () => {
    // No outcome report exists in the snippet: Snippets have no waitUntil, and
    // Pro's 2-subrequest budget could not afford one anyway.
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest());
    expect(log.otherCalls).toHaveLength(0);
    expect(log.policyCalls).toHaveLength(1);
    expect(log.originCalls).toHaveLength(1);
  });

  it('should export a default handler wired to the pasteable CONFIG', () => {
    expect(snippetDefault.fetch).toBeTypeOf('function');
  });

  it('should give the decision call 5 s by default, the budget every adapter shares', async () => {
    stubOutbound({ action: 'pass' });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await snippetDefault.fetch(siteRequest());
    expect(timeout).toHaveBeenCalledWith(5000);
  });

  it('should stay a single dependency-free file under the 32 KB Snippets limit', () => {
    const source = readFileSync(new URL('./snippet.js', import.meta.url), 'utf8');
    expect(/^import\s/m.test(source)).toBe(false);
    expect(new TextEncoder().encode(source).length).toBeLessThan(32 * 1024);
  });
});

describe('revision 2 forwarding', () => {
  function jarRequest(cookie: string, headers: Record<string, string> = {}): Request {
    return siteRequest({ headers: { 'user-agent': 'Mozilla/5.0', cookie, ...headers } });
  }

  it('should send the site every header and cookie it did not keep back', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(jarRequest('sid=abc; theme=dark', { 'x-tenant': 'acme' }));

    const { payload } = log.policyCalls[0];
    expect(payload.headers['x-tenant']).toBe('acme');
    expect(payload.cookies).toMatchObject({ sid: 'abc', theme: 'dark' });
    expect(payload.headerSet).toBeGreaterThanOrEqual(2);
    expect(payload.secure).toBe(true);
  });

  it('should keep back the names CONFIG excludes, and say which', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(jarRequest('sid=abc; theme=dark', { 'x-tenant': 'acme' }), {
      excludeHeaders: 'X-Tenant',
      excludeCookies: 'sid',
    });

    const { payload } = log.policyCalls[0];
    expect(payload.headers['x-tenant']).toBeUndefined();
    expect(payload.cookies?.sid).toBeUndefined();
    expect(payload.cookies?.theme).toBe('dark');
    // Echoed, not silent: a rule on an excluded name is skipped rather than
    // matching on a value the site never sent.
    expect(payload.excluded).toEqual({ headers: ['x-tenant'], cookies: ['sid'] });
  });

  it('should never forward the credentials the platform owns', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      jarRequest('sid=abc', {
        authorization: 'Bearer site-token',
        'proxy-authorization': 'Bearer proxy-token',
        'cf-access-jwt-assertion': 'access-jwt',
        'cf-access-client-id': 'access-id',
        'cf-access-client-secret': 'access-secret',
        'x-vercel-oidc-token': 'oidc',
      })
    );

    const { payload } = log.policyCalls[0];
    for (const name of [
      'authorization',
      'proxy-authorization',
      'cookie',
      'cf-access-jwt-assertion',
      'cf-access-client-id',
      'cf-access-client-secret',
      'x-vercel-oidc-token',
    ]) {
      expect(payload.headers[name]).toBeUndefined();
    }

    // Not quietly: a name we never send must not read as one the site withheld.
    expect(payload.droppedHeaders ?? []).not.toContain('authorization');
  });

  it('should hand a visitor id beside our cookie, after the origin cookie', async () => {
    stubOutbound(
      {
        action: 'pass',
        payment: {
          headers: { 'set-cookie': `__Host-d3pay=${SESSION}; Path=/` },
          setCookies: [`__Host-d3visitor=${VISITOR_ID}; Path=/`],
        },
      },
      { headers: { 'set-cookie': 'sid=abc; Path=/' } }
    );
    const res = await run(siteRequest());

    expect(res.headers.getSetCookie()).toEqual([
      'sid=abc; Path=/',
      `__Host-d3pay=${SESSION}; Path=/`,
      `__Host-d3visitor=${VISITOR_ID}; Path=/`,
    ]);
  });

  it('should carry a visitor id back in the cookie map (ADR 0087)', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(jarRequest(`__Host-d3visitor=${VISITOR_ID}; sid=abc`));

    // The id has no header of its own: the jar is the endpoint's only sight of
    // it, and a revision that does not forward one reads every visit as new.
    expect(log.policyCalls[0].payload.cookies?.['__Host-d3visitor']).toBe(VISITOR_ID);
  });

  it('should hand a minted visitor id to the browser without caching it anywhere shared', async () => {
    const log = stubOutbound(
      { action: 'pass', payment: { headers: { 'set-cookie': `__Host-d3visitor=${VISITOR_ID}; Path=/` } } },
      { headers: { 'set-cookie': 'sid=abc; Path=/', 'cache-control': 'public, max-age=600' } }
    );
    const res = await run(siteRequest());

    expect(res.headers.getSetCookie()).toEqual(['sid=abc; Path=/', `__Host-d3visitor=${VISITOR_ID}; Path=/`]);
    // `public` would let a CDN serve one visitor's id to the next.
    expect(res.headers.get('cache-control')).toBe('private, max-age=600');
    expect(log.originCalls).toHaveLength(1);
  });

  it('should build the payload the protocol builds, field for field', async () => {
    // The one part of the snippet still written by hand is the payload
    // assembly; everything it calls comes from packages/protocol. This pins the
    // assembly to `extractPayload` so a protocol change cannot pass unnoticed.
    const request = jarRequest('sid=abc; theme=dark', {
      'x-tenant': 'acme',
      accept: 'text/html',
      // Restored, because jarRequest replaces siteRequest's headers: without it
      // both sides read  and the field is never compared.
      'cf-connecting-ip': '203.0.113.7',
    });
    const log = stubOutbound({ action: 'pass' });
    await run(request.clone());

    const expected = await extractPayload(request, {
      ip: '203.0.113.7',
      adapterSet: 2,
      exclude: NO_EXCLUSIONS,
    });
    // Through JSON both sides, so a key the snippet drops by serialising is not a difference.
    const strip = (payload: RequestPayload) => {
      const { requestId: _id, timestamp: _at, ...rest } = JSON.parse(JSON.stringify(payload));
      return rest;
    };

    expect(strip(log.policyCalls[0].payload)).toEqual(strip(expected));
  });
});

describe('a pass the endpoint answered without resolving identity', () => {
  it('should build nothing for the origin from a pass verdict', async () => {
    // Nothing here reads `verdict` on a pass, so the endpoint may answer one
    // before it knows who is asking (ADR 0072). A build that put the tier on
    // the origin request would take that early answer away.
    const log = stubOutbound({
      action: 'pass',
      verdict: { verified: false, tier: 'claimed', reason: 'no-signature', identity: 'test-bot' },
    });
    await run(siteRequest({ headers: { 'user-agent': 'GPTBot/1.0', 'x-site': 'kept' } }));

    const sent = [...log.originCalls[0].headers];
    expect(sent.filter(([name, value]) => name.startsWith('x-d3') || value.includes('test-bot'))).toEqual([]);
    expect(log.originCalls[0].headers.get('x-site')).toBe('kept');
  });

  it('should pass a request the endpoint answered with no verdict at all', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest());

    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.originCalls).toHaveLength(1);
  });
});

describe('an exclusion list longer than the payload echoes', () => {
  it('should warn the site that its rules on a missing name will be skipped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubOutbound({ action: 'pass' });
    await run(siteRequest(), {
      excludeCookies: Array.from({ length: 129 }, (_, i) => `cookie_${i}`).join(','),
    });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('skips the rules that check one'));
    warn.mockRestore();
  });
});

describe('caps the snippet applies on top of the protocol', () => {
  it('should name content-digest when the body is past the hashable cap', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({
        method: 'POST',
        url: 'https://ai.d3.com/upload',
        body: 'x'.repeat(1_000_001),
        headers: { 'content-digest': 'sha-256=:AAAA:', 'cf-connecting-ip': '203.0.113.7' },
      })
    );

    const { payload } = log.policyCalls[0];
    // Dropped because 2 MB of memory cannot hash it — and named, so the endpoint
    // reads a signature over it as our cap rather than a header the agent omitted.
    expect(payload.headers['content-digest']).toBeUndefined();
    expect(payload.droppedHeaders).toContain('content-digest');
  });

  it('should not name content-digest on a large body that claimed none', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ method: 'POST', url: 'https://ai.d3.com/upload', body: 'x'.repeat(1_000_001) }));

    expect(log.policyCalls[0].payload.droppedHeaders ?? []).not.toContain('content-digest');
  });

  it('should flag a jar past the cap, so an unlisted cookie reads as withheld', async () => {
    const log = stubOutbound({ action: 'pass' });
    const jar = Array.from({ length: 400 }, (_, i) => `c${i}=v`).join('; ');
    await run(siteRequest({ headers: { 'user-agent': 'Mozilla/5.0', cookie: jar } }));

    const { payload } = log.policyCalls[0];
    expect(payload.droppedUnlisted?.cookies).toBe(true);
  });
});

describe('the drop list the snippet adds to', () => {
  it('should leave a full list full and flag the name it could not add', async () => {
    // 128 is what the payload's list carries; a 129th name is not a list the
    // endpoint reads, so the overflow flag has to carry it instead.
    const headers: Record<string, string> = {
      'content-digest': 'sha-256=:AAAA:',
      'cf-connecting-ip': '203.0.113.7',
    };
    for (let i = 0; i < 128; i++) headers[`x-big-${i}`] = 'v'.repeat(2049);

    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({ method: 'POST', url: 'https://ai.d3.com/upload', body: 'x'.repeat(1_000_001), headers })
    );

    const { payload } = log.policyCalls[0];
    expect(payload.droppedHeaders).toHaveLength(128);
    expect(payload.droppedHeaders).not.toContain('content-digest');
    expect(payload.droppedUnlisted?.headers).toBe(true);
  });
});

const RELAY_URL = 'https://edge-api.d3.com/v1/relay';

interface RelayLog extends FetchLog {
  relayCalls: Request[];
}

/** `stubOutbound`, with DNA's relay answering `relayAnswer` and the origin throwing once `originThrows` is set. */
function stubWithRelay(
  decision: ClientDecision,
  relayAnswer: () => Response,
  { originThrows = false }: { originThrows?: boolean } = {}
): RelayLog {
  const log: RelayLog = { policyCalls: [], originCalls: [], otherCalls: [], relayCalls: [] };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === POLICY_URL) {
      log.policyCalls.push({ headers: request.headers, payload: (await request.json()) as RequestPayload });
      return Response.json(decision);
    }

    if (request.url === RELAY_URL) {
      log.relayCalls.push(request);
      return relayAnswer();
    }

    if (input instanceof Request) {
      log.originCalls.push(request);
      if (originThrows) throw new Error('Too many subrequests');

      return new Response('origin says hi', { status: 200, headers: { 'content-type': 'text/html' } });
    }

    log.otherCalls.push(request.url);
    return new Response(null, { status: 500 });
  });
  return log;
}

function served(body = 'markdown says hi'): Response {
  return new Response(body, {
    status: 200,
    headers: { 'x-d3-relay': 'served', 'content-type': 'text/markdown', 'x-from': 'relay' },
  });
}

const RELAY_TO_MARKDOWN = { do: 'relay', to: 'markdown' };

const BODY_STEP = /"(?:html\.insert|json\.patch|text\.append)"/;

describe("a decision's plan: the shared vectors without a body step", () => {
  // A body step is read by name alone here, since the snippet never runs one.
  for (const vector of planVectors.cases.filter((c) => !BODY_STEP.test(JSON.stringify(c.plan)))) {
    it(`${vector.valid ? 'accepts' : 'refuses'} ${vector.name}`, async () => {
      stubOutbound({ action: 'pass', plan: vector.plan });
      const res = await run(siteRequest(), { relay: false });

      expect(res.headers.get('x-d3-edge') !== 'fail-open').toBe(vector.valid);
    });
  }
});

describe("a decision's plan", () => {
  it('runs request steps on what the origin gets, after our credentials are stripped', async () => {
    const log = stubOutbound({
      action: 'pass',
      plan: {
        request: [
          { do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' },
          { do: 'header.append', name: 'accept', value: 'text/markdown' },
          { do: 'header.remove', name: 'x-drop' },
          { do: 'cookie.remove', name: 'tracking' },
          { do: 'query.remove', name: 'utm_source' },
        ],
      },
    });
    const res = await run(
      siteRequest({
        url: 'https://ai.d3.com/page?x=1&utm_source=feed&d3pay_handoff=abc',
        headers: {
          accept: 'text/html',
          'x-drop': 'gone',
          cookie: `tracking=1; site=kept; __Host-d3pay=${SESSION}`,
        },
      })
    );

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    const origin = log.originCalls[0];
    expect(origin.url).toBe('https://ai.d3.com/page?x=1');
    expect(origin.headers.get('x-dna-agent')).toBe('GPTBot');
    expect(origin.headers.get('accept')).toBe('text/html, text/markdown');
    expect(origin.headers.has('x-drop')).toBe(false);
    expect(origin.headers.get('cookie')).toBe('site=kept');
  });

  it("runs response header steps whose `when` holds on the origin's answer, before its own header", async () => {
    stubOutbound(
      {
        action: 'pass',
        plan: {
          response: [
            { do: 'header.append', name: 'link', value: '</.well-known/poppy.json>; rel="alternate"' },
            {
              do: 'header.set',
              name: 'x-robots-tag',
              value: 'noai',
              when: { status: [200], type: ['text/html'] },
            },
            { do: 'header.set', name: 'x-missed', value: '1', when: { status: [404] } },
            { do: 'header.remove', name: 'x-origin' },
            { do: 'header.set', name: 'x-later', value: 'seen', when: { type: ['text/html'] } },
          ],
        },
      },
      { headers: { 'content-type': 'text/html; charset=utf-8', link: '</a>; rel="next"', 'x-origin': 'yes' } }
    );
    const res = await run(siteRequest());

    expect(res.headers.get('link')).toBe('</a>; rel="next", </.well-known/poppy.json>; rel="alternate"');
    expect(res.headers.get('x-robots-tag')).toBe('noai');
    expect(res.headers.has('x-missed')).toBe(false);
    expect(res.headers.has('x-origin')).toBe(false);
    expect(res.headers.get('x-later')).toBe('seen');
    expect(res.headers.get('x-d3-edge')).toBe('pass');
  });

  it('refuses a plan that names a protected header, and answers it as a call that failed', async () => {
    for (const plan of [
      { request: [{ do: 'header.set', name: 'authorization', value: 'Bearer forged' }] },
      { request: [{ do: 'header.set', name: 'd3pay-session', value: SESSION }] },
      { response: [{ do: 'header.set', name: 'set-cookie', value: 'a=1' }] },
      { response: [{ do: 'header.remove', name: 'content-security-policy' }] },
      { response: [{ do: 'header.set', name: 'x-d3-edge', value: 'pass' }] },
    ]) {
      const log = stubOutbound({ action: 'pass', plan });
      const res = await run(siteRequest());

      expect(res.headers.get('x-d3-edge')).toBe('fail-open');
      expect(log.originCalls[0].headers.has('authorization')).toBe(false);
      expect(log.originCalls[0].headers.has('d3pay-session')).toBe(false);
      expect(res.headers.has('set-cookie')).toBe(false);
    }
  });

  it('refuses a plan that removes a cookie or a parameter of ours', async () => {
    for (const step of [
      { do: 'cookie.remove', name: '__Host-d3pay' },
      { do: 'cookie.remove', name: '__Host-d3visitor' },
      { do: 'query.remove', name: 'd3pay_handoff' },
    ]) {
      stubOutbound({ action: 'pass', plan: { request: [step] } });
      const res = await run(siteRequest());

      expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    }
  });

  it('refuses the whole plan for one unknown step, and blocks it when the site fails closed', async () => {
    const plan = {
      request: [
        { do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' },
        { do: 'header.rename', name: 'x-a' },
      ],
    };
    const open = stubOutbound({ action: 'pass', plan });
    const passed = await run(siteRequest());
    expect(passed.headers.get('x-d3-edge')).toBe('fail-open');
    expect(open.originCalls[0].headers.has('x-dna-agent')).toBe(false);

    const closed = stubOutbound({ action: 'pass', plan });
    const blocked = await run(siteRequest(), { failMode: 'closed' });
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(closed.originCalls).toHaveLength(0);
  });

  it('answers 502 to a paying request whose plan it refuses, and never calls the origin', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = stubWithRelay(
      { action: 'pass', plan: { request: [{ do: 'header.rename', name: 'x-a' }, RELAY_TO_MARKDOWN] } },
      served
    );
    const res = await run(siteRequest({ headers: { cookie: `__Host-d3pay=${SESSION}` } }));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'payment_unavailable' });
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(log.originCalls).toHaveLength(0);
    expect(log.relayCalls).toHaveLength(0);
  });

  it('answers 502 step_unavailable for a must step it cannot run, without calling the origin', async () => {
    for (const step of [
      {
        do: 'html.insert',
        at: 'head-end',
        tag: 'meta',
        attrs: { name: 'robots', content: 'noai' },
        must: true,
      },
      { do: 'json.patch', ops: [{ op: 'remove', path: '/a' }], must: true },
      { do: 'text.append', at: 'end', text: 'x', must: true },
      { do: 'relay', to: 'markdown', must: true, when: { status: [404] } },
    ]) {
      const log = stubWithRelay({ action: 'pass', plan: { response: [step] } }, served);
      const res = await run(siteRequest());

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'step_unavailable' });
      expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
      expect(log.originCalls).toHaveLength(0);
      expect(log.relayCalls).toHaveLength(0);
    }
  });

  it('skips a step it cannot run that is not marked must, and runs the rest', async () => {
    const log = stubWithRelay(
      {
        action: 'pass',
        plan: {
          response: [
            { do: 'relay', to: 'markdown', when: { status: [200] } },
            { do: 'text.append', at: 'end', text: 'x' },
            { do: 'header.set', name: 'x-robots-tag', value: 'noai' },
          ],
        },
      },
      served
    );
    const res = await run(siteRequest());

    expect(await res.text()).toBe('origin says hi');
    expect(res.headers.get('x-robots-tag')).toBe('noai');
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.relayCalls).toHaveLength(0);
  });

  it('sends no outcome report, even when the plan asks for one', async () => {
    const log = stubOutbound({
      action: 'pass',
      plan: { request: [{ do: 'header.set', name: 'x-a', value: '1' }], report: true },
    });
    await run(siteRequest());

    expect(log.otherCalls).toEqual([]);
    expect(log.policyCalls).toHaveLength(1);
    expect(log.originCalls).toHaveLength(1);
  });
});

describe('relay by decision', () => {
  it('serves a marked relay answer in place of the origin, on the one subrequest left', async () => {
    const log = stubWithRelay(
      {
        action: 'pass',
        plan: { request: [{ do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' }, RELAY_TO_MARKDOWN] },
      },
      served
    );
    const res = await run(
      siteRequest({
        headers: {
          'user-agent': 'GPTBot/1.0',
          'cf-connecting-ip': '203.0.113.7',
          authorization: 'Basic site-login',
          cookie: `site=kept; __Host-d3pay=${SESSION}`,
          'x-d3-relay-service': 'forged',
          'x-internal-key': 'secret',
        },
      }),
      { excludeHeaders: 'X-Internal-Key' }
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('markdown says hi');
    expect(res.headers.get('x-d3-edge')).toBe('relay');
    expect(res.headers.has('x-d3-relay')).toBe(false);
    expect(res.headers.get('x-from')).toBe('relay');
    expect(log.originCalls).toHaveLength(0);
    expect(log.policyCalls).toHaveLength(1);

    const sent = log.relayCalls[0].headers;
    expect(sent.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(sent.get('x-d3-relay-service')).toBe('markdown');
    expect(sent.get('x-d3-method')).toBe('GET');
    expect(sent.get('x-d3-host')).toBe('ai.d3.com');
    expect(sent.get('x-d3-uri')).toBe('/page?x=1');
    expect(sent.get('x-d3-real-ip')).toBe('203.0.113.7');
    expect(sent.get('x-dna-agent')).toBe('GPTBot');
    expect(sent.get('d3pay-session')).toBe(SESSION);
    expect(sent.has('cookie')).toBe(false);
    expect(sent.has('x-internal-key')).toBe(false);
  });

  it('sends the relay our credentials as a decision call does, and never the platform credentials', async () => {
    const log = stubWithRelay({ action: 'pass', plan: { request: [RELAY_TO_MARKDOWN] } }, served);
    await run(
      siteRequest({
        url: `https://ai.d3.com/page?x=1&d3pay_handoff=${HANDOFF}`,
        headers: {
          'cf-connecting-ip': '203.0.113.7',
          cookie: `__Host-d3pay=${SESSION}; __Host-d3person=${PASS}`,
          'payment-signature': 'sig',
          'mcp-param-dna-key': KEY,
          'x-vercel-oidc-token': 'oidc',
          'cf-access-jwt-assertion': 'jwt',
          'cf-access-client-id': 'id',
          'cf-access-client-secret': 'secret',
        },
      })
    );

    const sent = log.relayCalls[0].headers;
    expect(sent.get('payment-signature')).toBe('sig');
    expect(sent.get('d3pay-session')).toBe(SESSION);
    expect(sent.get('d3pay-person')).toBe(PASS);
    expect(sent.get('x-d3-uri')).toBe(`/page?x=1&d3pay_handoff=${HANDOFF}`);
    for (const name of [
      'mcp-param-dna-key',
      'x-vercel-oidc-token',
      'cf-access-jwt-assertion',
      'cf-access-client-id',
      'cf-access-client-secret',
    ]) {
      expect(sent.has(name)).toBe(false);
    }
  });

  it("puts the pass's payment headers and cookies on a served relay", async () => {
    stubWithRelay(
      {
        action: 'pass',
        payment: {
          headers: { 'payment-receipt': 'receipt' },
          setCookies: ['__Host-d3pay=ROTATED; Path=/; Secure; HttpOnly'],
        },
        plan: { request: [RELAY_TO_MARKDOWN] },
      },
      served
    );
    const res = await run(siteRequest({ headers: { cookie: `__Host-d3pay=${SESSION}` } }));

    expect(res.headers.get('x-d3-edge')).toBe('relay');
    expect(res.headers.get('payment-receipt')).toBe('receipt');
    expect(res.headers.getSetCookie()).toContain('__Host-d3pay=ROTATED; Path=/; Secure; HttpOnly');
    expect(res.headers.get('cache-control')).toMatch(/^private/);
  });

  it('answers 502 step_unavailable for a must relay that is not served, whatever onFail says', async () => {
    for (const answer of [
      () => new Response('unmarked', { status: 200 }),
      () => new Response('declined', { status: 200, headers: { 'x-d3-relay': 'declined' } }),
    ]) {
      const log = stubWithRelay(
        { action: 'pass', plan: { request: [{ ...RELAY_TO_MARKDOWN, onFail: 'origin', must: true }] } },
        answer
      );
      const res = await run(siteRequest());

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'step_unavailable' });
      expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
      expect(log.originCalls).toHaveLength(0);
    }
  });

  it.each([
    [
      'a must step it cannot run',
      { response: [{ do: 'text.append', at: 'end', text: 'x', must: true }] },
      {},
    ],
    ['a must relay not served', { request: [{ ...RELAY_TO_MARKDOWN, onFail: 'origin', must: true }] }, {}],
    ['a relay the origin may not take', { request: [RELAY_TO_MARKDOWN] }, {}],
    ['a must relay with relay off', { request: [{ ...RELAY_TO_MARKDOWN, must: true }] }, { relay: false }],
  ])("carries a settled payment's receipt and cookie on the 502 for %s", async (_case, plan, config) => {
    stubWithRelay(
      {
        action: 'pass',
        payment: {
          headers: { 'payment-receipt': 'receipt' },
          setCookies: ['__Host-d3pay=s; Path=/; Secure'],
        },
        plan,
      } as unknown as ClientDecision,
      () => new Response('unmarked', { status: 200 })
    );
    const res = await run(siteRequest(), config);

    expect(res.status).toBe(502);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(res.headers.get('payment-receipt')).toBe('receipt');
    expect(res.headers.getSetCookie()).toEqual(['__Host-d3pay=s; Path=/; Secure']);
  });

  it("carries a settled payment's receipt onto the origin when it refuses the plan and fails open", async () => {
    stubWithRelay(
      {
        action: 'pass',
        payment: { headers: { 'payment-receipt': 'receipt' } },
        plan: { request: [{ do: 'unknown.step' }] },
      } as unknown as ClientDecision,
      () => new Response('unmarked', { status: 200 })
    );
    const res = await run(siteRequest());

    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(res.headers.get('payment-receipt')).toBe('receipt');
  });

  it('never shows a relay answer that is not marked served', async () => {
    for (const answer of [
      () => new Response('unmarked', { status: 200 }),
      () => new Response('declined', { status: 200, headers: { 'x-d3-relay': 'declined' } }),
      () => new Response('other', { status: 200, headers: { 'x-d3-relay': 'Served' } }),
    ]) {
      const log = stubWithRelay({ action: 'pass', plan: { request: [RELAY_TO_MARKDOWN] } }, answer);
      const res = await run(siteRequest());

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'relay_unavailable' });
      expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
      expect(log.originCalls).toHaveLength(0);
    }
  });

  it('falls back to the origin for a GET whose relay step says onFail origin', async () => {
    const log = stubWithRelay(
      { action: 'pass', plan: { request: [{ ...RELAY_TO_MARKDOWN, onFail: 'origin' }] } },
      () => new Response('unmarked', { status: 200 })
    );
    const res = await run(
      siteRequest({
        url: `https://ai.d3.com/page?x=1&d3pay_handoff=${HANDOFF}`,
        headers: { cookie: `site=kept; __Host-d3pay=${SESSION}`, 'payment-signature': 'sig' },
      })
    );

    expect(await res.text()).toBe('origin says hi');
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(log.originCalls).toHaveLength(1);
    expect(log.originCalls[0].url).toBe('https://ai.d3.com/page?x=1');
    expect(log.originCalls[0].headers.get('cookie')).toBe('site=kept');
    expect(log.originCalls[0].headers.has('payment-signature')).toBe(false);
  });

  it("puts the pass's payment headers on the origin answer a failed relay falls back to", async () => {
    stubWithRelay(
      {
        action: 'pass',
        payment: { headers: { 'payment-receipt': 'receipt' } },
        plan: { request: [{ ...RELAY_TO_MARKDOWN, onFail: 'origin' }] },
      },
      () => new Response('unmarked', { status: 200 })
    );
    const res = await run(siteRequest());

    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(res.headers.get('payment-receipt')).toBe('receipt');
  });

  it('answers 502 when the platform refuses the fallback as a third subrequest', async () => {
    stubWithRelay(
      { action: 'pass', plan: { request: [{ ...RELAY_TO_MARKDOWN, onFail: 'origin' }] } },
      () => new Response('unmarked', { status: 503 }),
      { originThrows: true }
    );
    const res = await run(siteRequest());

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'relay_unavailable' });
  });

  it('never falls back to the origin for a request with a body', async () => {
    const log = stubWithRelay(
      { action: 'pass', plan: { request: [{ ...RELAY_TO_MARKDOWN, onFail: 'origin' }] } },
      () => new Response('unmarked', { status: 200 })
    );
    const res = await run(siteRequest({ method: 'POST', body: '{"a":1}' }));

    expect(res.status).toBe(502);
    expect(log.originCalls).toHaveLength(0);
  });

  it('streams a POST body to the relay as it came', async () => {
    const log = stubWithRelay({ action: 'pass', plan: { request: [RELAY_TO_MARKDOWN] } }, served);
    const res = await run(siteRequest({ method: 'POST', body: '{"a":1}' }));

    expect(res.headers.get('x-d3-edge')).toBe('relay');
    expect(log.relayCalls[0].method).toBe('POST');
    expect(await log.relayCalls[0].text()).toBe('{"a":1}');
  });

  it('with relay off, answers 502 for a must relay and sends a plain one to the origin', async () => {
    const must = stubWithRelay(
      { action: 'pass', plan: { request: [{ ...RELAY_TO_MARKDOWN, must: true }] } },
      served
    );
    const refused = await run(siteRequest(), { relay: false });
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: 'step_unavailable' });
    expect(must.originCalls).toHaveLength(0);
    expect(must.relayCalls).toHaveLength(0);

    const plain = stubWithRelay(
      {
        action: 'pass',
        plan: { request: [{ do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' }, RELAY_TO_MARKDOWN] },
      },
      served
    );
    const passed = await run(siteRequest(), { relay: false });
    expect(passed.headers.get('x-d3-edge')).toBe('pass');
    expect(plain.relayCalls).toHaveLength(0);
    expect(plain.originCalls[0].headers.get('x-dna-agent')).toBe('GPTBot');
  });

  it('relays to nothing but https beside the decision endpoint', async () => {
    const decisionUrl = 'http://dna.internal/v1/decision';
    const otherCalls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url !== decisionUrl) {
        otherCalls.push(request.url);
        return new Response('origin says hi');
      }

      return Response.json({ action: 'pass', plan: { request: [{ ...RELAY_TO_MARKDOWN, must: true }] } });
    });
    const res = await run(siteRequest(), { endpoint: decisionUrl });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'step_unavailable' });
    expect(otherCalls).toEqual([]);
  });
});
